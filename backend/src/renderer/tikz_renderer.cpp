/**
 * @file tikz_renderer.cpp
 * @brief Implementation of TikzRenderer with POSIX cache, single-flight dedup,
 *        short-TTL error cache, LRU eviction, and lightweight POSIX HTTP/1.1 client.
 */

#include "cme/renderer/tikz_renderer.hpp"
#include "cme/auth/crypto_utils.hpp"

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <cstring>
#include <fstream>
#include <iostream>
#include <random>
#include <sstream>
#include <vector>

#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

namespace cme::renderer {

namespace {

std::string normalize_source(std::string_view raw) {
    std::string out;
    out.reserve(raw.size());
    for (size_t i = 0; i < raw.size(); ++i) {
        if (raw[i] == '\r') {
            if (i + 1 < raw.size() && raw[i + 1] == '\n') {
                ++i;
            }
            out.push_back('\n');
        } else {
            out.push_back(raw[i]);
        }
    }
    auto start = out.find_first_not_of(" \t\n\r");
    if (start == std::string::npos) {
        return {};
    }
    auto end = out.find_last_not_of(" \t\n\r");
    return out.substr(start, end - start + 1);
}

struct ParsedUrl {
    bool valid{false};
    std::string host;
    std::string port{"80"};
    std::string base_path;
};

ParsedUrl parse_http_url(std::string_view url) {
    ParsedUrl res;
    if (url.starts_with("http://")) {
        url.remove_prefix(7);
    } else {
        return res;
    }

    size_t slash_pos = url.find('/');
    std::string_view authority = (slash_pos == std::string_view::npos) ? url : url.substr(0, slash_pos);
    if (slash_pos != std::string_view::npos) {
        res.base_path = std::string(url.substr(slash_pos));
        while (!res.base_path.empty() && res.base_path.back() == '/') {
            res.base_path.pop_back();
        }
    }

    if (authority.empty()) {
        return res;
    }

    if (authority.starts_with("[")) {
        size_t close_b = authority.find(']');
        if (close_b == std::string_view::npos) return res;
        res.host = std::string(authority.substr(1, close_b - 1));
        if (close_b + 1 < authority.size() && authority[close_b + 1] == ':') {
            res.port = std::string(authority.substr(close_b + 2));
        }
    } else {
        size_t colon = authority.rfind(':');
        if (colon != std::string_view::npos) {
            res.host = std::string(authority.substr(0, colon));
            res.port = std::string(authority.substr(colon + 1));
        } else {
            res.host = std::string(authority);
        }
    }

    res.valid = !res.host.empty() && !res.port.empty();
    return res;
}

struct HttpResponse {
    bool transport_ok{false};
    bool timed_out{false};
    int status_code{0};
    std::string content_type;
    std::string body;
    std::string transport_error;
};

std::string decode_chunked_body(std::string_view raw) {
    std::string decoded;
    size_t pos = 0;
    while (pos < raw.size()) {
        size_t line_end = raw.find("\r\n", pos);
        if (line_end == std::string_view::npos) break;
        std::string size_hex(raw.substr(pos, line_end - pos));
        auto semi = size_hex.find(';');
        if (semi != std::string::npos) size_hex.resize(semi);
        size_t chunk_size = 0;
        try {
            chunk_size = std::stoul(size_hex, nullptr, 16);
        } catch (...) {
            break;
        }
        pos = line_end + 2;
        if (chunk_size == 0) break;
        if (pos + chunk_size > raw.size()) {
            decoded.append(raw.substr(pos));
            break;
        }
        decoded.append(raw.substr(pos, chunk_size));
        pos += chunk_size;
        if (pos + 2 <= raw.size() && raw[pos] == '\r' && raw[pos + 1] == '\n') {
            pos += 2;
        }
    }
    return decoded;
}

HttpResponse http_request(
    const std::string& base_url,
    const std::string& method,
    const std::string& path,
    const std::string& body,
    const std::string& content_type,
    int timeout_seconds
) {
    HttpResponse resp;
    auto parsed = parse_http_url(base_url);
    if (!parsed.valid) {
        resp.transport_error = "Invalid TikZ renderer URL: " + base_url;
        return resp;
    }

    struct addrinfo hints{};
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;

    struct addrinfo* addrs = nullptr;
    int gai_err = ::getaddrinfo(parsed.host.c_str(), parsed.port.c_str(), &hints, &addrs);
    if (gai_err != 0 || !addrs) {
        resp.transport_error = std::string("Failed to resolve TikZ renderer host: ") + ::gai_strerror(gai_err);
        return resp;
    }

    int fd = -1;
    int connect_timeout_ms = std::min(timeout_seconds * 1000, 3000);
    for (struct addrinfo* p = addrs; p != nullptr; p = p->ai_next) {
        fd = ::socket(p->ai_family, p->ai_socktype | SOCK_CLOEXEC, p->ai_protocol);
        if (fd < 0) continue;

        int flags = ::fcntl(fd, F_GETFL, 0);
        ::fcntl(fd, F_SETFL, flags | O_NONBLOCK);

        int rc = ::connect(fd, p->ai_addr, p->ai_addrlen);
        if (rc == 0) {
            ::fcntl(fd, F_SETFL, flags);
            break;
        }
        if (errno == EINPROGRESS) {
            struct pollfd pfd{};
            pfd.fd = fd;
            pfd.events = POLLOUT;
            int prc = ::poll(&pfd, 1, connect_timeout_ms);
            if (prc > 0) {
                int so_err = 0;
                socklen_t len = sizeof(so_err);
                if (::getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &len) == 0 && so_err == 0) {
                    ::fcntl(fd, F_SETFL, flags);
                    break;
                }
            }
        }
        ::close(fd);
        fd = -1;
    }
    ::freeaddrinfo(addrs);

    if (fd < 0) {
        resp.transport_error = "Could not connect to TikZ renderer at " + base_url;
        return resp;
    }

    struct timeval tv{};
    tv.tv_sec = std::max(1, timeout_seconds);
    tv.tv_usec = 0;
    ::setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    ::setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    std::string full_path = parsed.base_path + path;
    std::ostringstream req;
    req << method << " " << full_path << " HTTP/1.1\r\n"
        << "Host: " << parsed.host << ":" << parsed.port << "\r\n"
        << "Connection: close\r\n";
    if (!body.empty()) {
        req << "Content-Type: " << content_type << "\r\n"
            << "Content-Length: " << body.size() << "\r\n";
    }
    req << "\r\n" << body;

    std::string req_str = req.str();
    size_t sent = 0;
    while (sent < req_str.size()) {
        ssize_t n = ::send(fd, req_str.data() + sent, req_str.size() - sent, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                resp.timed_out = true;
                resp.transport_error = "Timed out sending request to TikZ renderer";
            } else {
                resp.transport_error = std::string("Socket send error: ") + std::strerror(errno);
            }
            ::close(fd);
            return resp;
        }
        sent += static_cast<size_t>(n);
    }

    std::string raw_resp;
    char buf[8192];
    constexpr size_t kMaxResponseBytes = 16 * 1024 * 1024; // 16 MB safety cap
    while (true) {
        ssize_t n = ::recv(fd, buf, sizeof(buf), 0);
        if (n > 0) {
            if (raw_resp.size() + static_cast<size_t>(n) > kMaxResponseBytes) {
                resp.transport_error = "TikZ renderer response exceeded 16 MB limit";
                ::close(fd);
                return resp;
            }
            raw_resp.append(buf, static_cast<size_t>(n));
        } else if (n == 0) {
            break;
        } else {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                resp.timed_out = true;
                resp.transport_error = "TikZ renderer timed out";
            } else {
                resp.transport_error = std::string("Socket recv error: ") + std::strerror(errno);
            }
            ::close(fd);
            return resp;
        }
    }
    ::close(fd);

    size_t header_end = raw_resp.find("\r\n\r\n");
    if (header_end == std::string::npos) {
        resp.transport_error = "Malformed HTTP response from TikZ renderer";
        return resp;
    }

    std::string header_block = raw_resp.substr(0, header_end);
    std::string raw_body = raw_resp.substr(header_end + 4);

    std::istringstream hs(header_block);
    std::string status_line;
    if (!std::getline(hs, status_line)) {
        resp.transport_error = "Empty HTTP status line from TikZ renderer";
        return resp;
    }
    {
        std::istringstream sls(status_line);
        std::string http_ver;
        sls >> http_ver >> resp.status_code;
    }

    bool is_chunked = false;
    std::string hline;
    while (std::getline(hs, hline)) {
        if (!hline.empty() && hline.back() == '\r') hline.pop_back();
        auto colon = hline.find(':');
        if (colon == std::string::npos) continue;
        std::string key = hline.substr(0, colon);
        std::string val = hline.substr(colon + 1);
        for (char& c : key) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        auto vs = val.find_first_not_of(" \t");
        val = (vs == std::string::npos) ? "" : val.substr(vs);

        if (key == "content-type") {
            resp.content_type = val;
        } else if (key == "transfer-encoding") {
            std::string lv = val;
            for (char& c : lv) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
            if (lv.find("chunked") != std::string::npos) {
                is_chunked = true;
            }
        }
    }

    resp.body = is_chunked ? decode_chunked_body(raw_body) : std::move(raw_body);
    resp.transport_ok = (resp.status_code > 0);
    return resp;
}

uint64_t random_nonce() {
    static thread_local std::mt19937_64 rng(std::random_device{}());
    return rng();
}

} // namespace

TikzRenderer::TikzRenderer(config::TikzConfig config, std::filesystem::path cache_dir)
    : config_(std::move(config)), cache_dir_(std::move(cache_dir)) {
    if (config_.enabled) {
        std::error_code ec;
        std::filesystem::create_directories(cache_dir_, ec);
        if (ec) {
            std::cerr << "[WARN] Could not create TikZ cache dir " << cache_dir_
                      << ": " << ec.message() << "\n";
        }
    }
}

std::string TikzRenderer::compute_hash(std::string_view source) {
    std::string norm = normalize_source(source);
    std::string key;
    key.reserve(kRendererVersion.size() + 1 + norm.size());
    key.append(kRendererVersion);
    key.push_back('\0');
    key.append(norm);
    return auth::sha256_hex(key);
}

bool TikzRenderer::is_valid_hash(std::string_view hash) noexcept {
    if (hash.size() != 64) return false;
    for (char c : hash) {
        bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
        if (!ok) return false;
    }
    return true;
}

std::filesystem::path TikzRenderer::cache_path_for_hash(std::string_view hash) const {
    std::string prefix(hash.substr(0, 2));
    std::string filename(hash);
    filename.append(".svg");
    return cache_dir_ / prefix / filename;
}

std::optional<std::string> TikzRenderer::get_cached_svg(std::string_view hash) {
    if (!is_valid_hash(hash)) return std::nullopt;
    auto path = cache_path_for_hash(hash);

    std::error_code ec;
    if (!std::filesystem::is_regular_file(path, ec)) {
        return std::nullopt;
    }

    std::ifstream ifs(path, std::ios::binary);
    if (!ifs) {
        return std::nullopt;
    }
    std::ostringstream ss;
    ss << ifs.rdbuf();
    std::string content = ss.str();
    if (content.empty()) {
        return std::nullopt;
    }

    // Throttled mtime touch for LRU eviction accuracy (only if older than 1 hour)
    auto mtime = std::filesystem::last_write_time(path, ec);
    if (!ec) {
        auto now = std::filesystem::file_time_type::clock::now();
        if (now - mtime > std::chrono::hours(1)) {
            std::filesystem::last_write_time(path, now, ec);
        }
    }

    return content;
}

bool TikzRenderer::write_cache_atomic(std::string_view hash, std::string_view svg_content) {
    auto target = cache_path_for_hash(hash);
    std::error_code ec;
    std::filesystem::create_directories(target.parent_path(), ec);
    if (ec) {
        std::cerr << "[WARN] Failed to create TikZ cache subdir: " << ec.message() << "\n";
        return false;
    }

    std::ostringstream tmp_name;
    tmp_name << "." << target.filename().string() << "." << random_nonce() << ".tmp";
    auto tmp_path = target.parent_path() / tmp_name.str();

    int fd = ::open(tmp_path.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) {
        return false;
    }

    const char* ptr = svg_content.data();
    size_t remaining = svg_content.size();
    while (remaining > 0) {
        ssize_t n = ::write(fd, ptr, remaining);
        if (n < 0) {
            if (errno == EINTR) continue;
            ::close(fd);
            std::filesystem::remove(tmp_path, ec);
            return false;
        }
        ptr += n;
        remaining -= static_cast<size_t>(n);
    }

    ::fsync(fd);
    ::close(fd);

    std::filesystem::rename(tmp_path, target, ec);
    if (ec) {
        std::filesystem::remove(tmp_path, ec);
        return false;
    }
    return true;
}

TikzRenderResult TikzRenderer::call_sidecar_render(
    std::string_view normalized_source,
    const std::string& hash
) const {
    TikzRenderResult result;
    result.hash = hash;

    nlohmann::json payload = {
        {"source", normalized_source}
    };

    auto http_res = http_request(
        config_.renderer_url,
        "POST",
        "/render",
        payload.dump(),
        "application/json",
        config_.timeout_seconds + 3
    );

    if (!http_res.transport_ok) {
        result.ok = false;
        result.http_status = http_res.timed_out ? 504 : 503;
        result.error = http_res.timed_out
            ? "TikZ compilation timed out"
            : "TikZ renderer service unavailable";
        result.details = http_res.transport_error;
        return result;
    }

    if (http_res.status_code == 200) {
        if (http_res.body.find("<svg") == std::string::npos) {
            result.ok = false;
            result.http_status = 502;
            result.error = "TikZ renderer returned invalid SVG payload";
            return result;
        }
        result.ok = true;
        result.http_status = 200;
        result.svg = std::move(http_res.body);
        result.cached = false;
        return result;
    }

    result.ok = false;
    result.http_status = http_res.status_code;
    try {
        auto err_json = nlohmann::json::parse(http_res.body);
        result.error = err_json.value("error", "TikZ compilation failed");
        result.details = err_json.value("details", "");
    } catch (...) {
        result.error = "TikZ compilation failed (HTTP " + std::to_string(http_res.status_code) + ")";
        result.details = http_res.body.substr(0, 1024);
    }
    return result;
}

TikzRenderResult TikzRenderer::render(std::string_view source) {
    TikzRenderResult result;

    if (!config_.enabled) {
        result.http_status = 503;
        result.error = "TikZ rendering is disabled on this server";
        result.details = "Enable tikz.enabled in config.yaml and start the tikz-renderer sidecar.";
        return result;
    }

    std::string norm = normalize_source(source);
    if (norm.empty()) {
        result.http_status = 400;
        result.error = "TikZ source is empty";
        return result;
    }
    if (norm.size() > config_.max_source_bytes) {
        result.http_status = 413;
        result.error = "TikZ source exceeds maximum allowed size (" +
                       std::to_string(config_.max_source_bytes) + " bytes)";
        return result;
    }

    std::string hash = compute_hash(norm);
    result.hash = hash;

    // 1. Check durable POSIX disk cache
    if (auto cached_svg = get_cached_svg(hash)) {
        result.ok = true;
        result.http_status = 200;
        result.svg = std::move(*cached_svg);
        result.cached = true;
        return result;
    }

    // 2. Check short-TTL in-memory error cache (prevents hammering sidecar on broken diagrams)
    if (config_.error_cache_ttl_seconds > 0) {
        std::lock_guard<std::mutex> lock(error_cache_mutex_);
        auto it = error_cache_.find(hash);
        if (it != error_cache_.end()) {
            if (std::chrono::steady_clock::now() < it->second.expires_at) {
                result.ok = false;
                result.http_status = it->second.http_status;
                result.error = it->second.error;
                result.details = it->second.details;
                return result;
            }
            error_cache_.erase(it);
        }
    }

    // 3. Single-flight deduplication across concurrent requests for the same hash
    std::shared_ptr<InFlightState> flight;
    bool is_leader = false;
    {
        std::lock_guard<std::mutex> lock(in_flight_mutex_);
        auto it = in_flight_.find(hash);
        if (it != in_flight_.end()) {
            flight = it->second;
            is_leader = false;
        } else {
            flight = std::make_shared<InFlightState>();
            in_flight_.emplace(hash, flight);
            is_leader = true;
        }
    }

    if (!is_leader) {
        std::unique_lock<std::mutex> flock(flight->mutex);
        flight->cv.wait(flock, [&flight]() { return flight->done; });
        return flight->result;
    }

    // Re-check disk cache once inside leader in case a previous leader just finished
    TikzRenderResult final_res;
    if (auto cached_svg = get_cached_svg(hash)) {
        final_res.ok = true;
        final_res.http_status = 200;
        final_res.hash = hash;
        final_res.svg = std::move(*cached_svg);
        final_res.cached = true;
    } else {
        final_res = call_sidecar_render(norm, hash);
        if (final_res.ok) {
            write_cache_atomic(hash, final_res.svg);
            maybe_enforce_cache_limit();
        } else if (final_res.http_status == 422 && config_.error_cache_ttl_seconds > 0) {
            std::lock_guard<std::mutex> elock(error_cache_mutex_);
            if (error_cache_.size() > 512) {
                error_cache_.clear();
            }
            error_cache_[hash] = CachedError{
                final_res.http_status,
                final_res.error,
                final_res.details,
                std::chrono::steady_clock::now() + std::chrono::seconds(config_.error_cache_ttl_seconds)
            };
        }
    }

    {
        std::lock_guard<std::mutex> flock(flight->mutex);
        flight->result = final_res;
        flight->done = true;
    }
    flight->cv.notify_all();

    {
        std::lock_guard<std::mutex> lock(in_flight_mutex_);
        in_flight_.erase(hash);
    }

    return final_res;
}

void TikzRenderer::maybe_enforce_cache_limit() {
    if (config_.max_cache_mb == 0) return;

    bool should_run = false;
    {
        std::lock_guard<std::mutex> lock(eviction_mutex_);
        writes_since_eviction_++;
        auto now = std::chrono::steady_clock::now();
        if (writes_since_eviction_ >= 25 ||
            (now - last_eviction_check_) > std::chrono::seconds(60)) {
            writes_since_eviction_ = 0;
            last_eviction_check_ = now;
            should_run = true;
        }
    }
    if (should_run) {
        enforce_cache_limit();
    }
}

void TikzRenderer::enforce_cache_limit() {
    if (config_.max_cache_mb == 0) return;

    std::error_code ec;
    if (!std::filesystem::exists(cache_dir_, ec)) return;

    struct CacheEntry {
        std::filesystem::path path;
        uint64_t size;
        std::filesystem::file_time_type mtime;
    };

    std::vector<CacheEntry> entries;
    uint64_t total_bytes = 0;

    for (const auto& entry : std::filesystem::recursive_directory_iterator(cache_dir_, ec)) {
        if (ec) break;
        if (!entry.is_regular_file(ec)) continue;
        if (entry.path().extension() != ".svg") continue;
        uint64_t sz = entry.file_size(ec);
        if (ec) continue;
        auto mt = entry.last_write_time(ec);
        if (ec) continue;
        total_bytes += sz;
        entries.push_back({entry.path(), sz, mt});
    }

    uint64_t max_bytes = static_cast<uint64_t>(config_.max_cache_mb) * 1024ULL * 1024ULL;
    if (total_bytes <= max_bytes) return;

    // Evict oldest entries until we are down to 80% of the budget
    uint64_t target_bytes = (max_bytes * 80ULL) / 100ULL;
    std::sort(entries.begin(), entries.end(), [](const CacheEntry& a, const CacheEntry& b) {
        return a.mtime < b.mtime;
    });

    for (const auto& item : entries) {
        if (total_bytes <= target_bytes) break;
        std::filesystem::remove(item.path, ec);
        if (!ec) {
            total_bytes = (total_bytes > item.size) ? (total_bytes - item.size) : 0;
        }
    }
}

nlohmann::json TikzRenderer::check_health() const {
    if (!config_.enabled) {
        return {
            {"enabled", false},
            {"status", "disabled"}
        };
    }

    uint64_t cache_entries = 0;
    uint64_t cache_bytes = 0;
    std::error_code ec;
    if (std::filesystem::exists(cache_dir_, ec)) {
        for (const auto& entry : std::filesystem::recursive_directory_iterator(cache_dir_, ec)) {
            if (ec) break;
            if (entry.is_regular_file(ec) && entry.path().extension() == ".svg") {
                cache_entries++;
                cache_bytes += entry.file_size(ec);
            }
        }
    }

    auto http_res = http_request(config_.renderer_url, "GET", "/health", "", "", 2);
    if (!http_res.transport_ok) {
        return {
            {"enabled", true},
            {"status", "unavailable"},
            {"renderer_url", config_.renderer_url},
            {"error", http_res.transport_error},
            {"cache_entries", cache_entries},
            {"cache_bytes", cache_bytes}
        };
    }

    nlohmann::json sidecar_json = nlohmann::json::object();
    try {
        sidecar_json = nlohmann::json::parse(http_res.body);
    } catch (...) {}

    std::string status = (http_res.status_code == 200) ? "ok" : "degraded";
    return {
        {"enabled", true},
        {"status", status},
        {"renderer_url", config_.renderer_url},
        {"cache_entries", cache_entries},
        {"cache_bytes", cache_bytes},
        {"sidecar", sidecar_json}
    };
}

} // namespace cme::renderer
