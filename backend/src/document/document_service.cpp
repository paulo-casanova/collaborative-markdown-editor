#include "cme/document/document_service.hpp"
#include "cme/document/entity_extractor.hpp"
#include <filesystem>
#include <iostream>
#include <sstream>
#include <algorithm>
#include <cctype>
#include <chrono>
#include <iomanip>
#include <map>
#include <unordered_set>
#include <unordered_map>
#include <zlib.h>

namespace cme::document {

namespace {

struct ZipFileEntry {
    std::string path_in_zip;
    std::string data;
};

std::string create_zip_archive(const std::vector<ZipFileEntry>& entries) {
    std::string zip;
    struct CentralDirHeader {
        std::string path;
        uint32_t crc{0};
        uint32_t comp_size{0};
        uint32_t uncomp_size{0};
        uint32_t local_header_offset{0};
        uint16_t method{0};
    };
    std::vector<CentralDirHeader> cd_headers;

    auto write_u16 = [](std::string& s, uint16_t v) {
        s.push_back(static_cast<char>(v & 0xFF));
        s.push_back(static_cast<char>((v >> 8) & 0xFF));
    };
    auto write_u32 = [](std::string& s, uint32_t v) {
        s.push_back(static_cast<char>(v & 0xFF));
        s.push_back(static_cast<char>((v >> 8) & 0xFF));
        s.push_back(static_cast<char>((v >> 16) & 0xFF));
        s.push_back(static_cast<char>((v >> 24) & 0xFF));
    };

    for (const auto& entry : entries) {
        uint32_t local_offset = static_cast<uint32_t>(zip.size());
        uint32_t crc = static_cast<uint32_t>(
            crc32(0L, reinterpret_cast<const Bytef*>(entry.data.data()), static_cast<uInt>(entry.data.size()))
        );

        std::string deflated;
        bool use_deflate = false;
        if (!entry.data.empty()) {
            z_stream strm{};
            if (deflateInit2(&strm, Z_DEFAULT_COMPRESSION, Z_DEFLATED, -MAX_WBITS, 8, Z_DEFAULT_STRATEGY) == Z_OK) {
                deflated.resize(entry.data.size() + 512);
                strm.next_in = reinterpret_cast<Bytef*>(const_cast<char*>(entry.data.data()));
                strm.avail_in = static_cast<uInt>(entry.data.size());
                strm.next_out = reinterpret_cast<Bytef*>(deflated.data());
                strm.avail_out = static_cast<uInt>(deflated.size());
                if (deflate(&strm, Z_FINISH) == Z_STREAM_END) {
                    deflated.resize(strm.total_out);
                    if (deflated.size() < entry.data.size()) {
                        use_deflate = true;
                    }
                }
                deflateEnd(&strm);
            }
        }

        uint16_t method = use_deflate ? 8 : 0;
        const std::string& payload = use_deflate ? deflated : entry.data;
        uint32_t comp_size = static_cast<uint32_t>(payload.size());
        uint32_t uncomp_size = static_cast<uint32_t>(entry.data.size());

        // Local file header: 0x04034b50
        write_u32(zip, 0x04034b50);
        write_u16(zip, 20); // version needed: 2.0
        write_u16(zip, 0x0800); // flags: UTF-8 filename
        write_u16(zip, method);
        write_u16(zip, 0); // mod time
        write_u16(zip, 0); // mod date
        write_u32(zip, crc);
        write_u32(zip, comp_size);
        write_u32(zip, uncomp_size);
        write_u16(zip, static_cast<uint16_t>(entry.path_in_zip.size()));
        write_u16(zip, 0); // extra field len
        zip.append(entry.path_in_zip);
        zip.append(payload);

        cd_headers.push_back({
            .path = entry.path_in_zip,
            .crc = crc,
            .comp_size = comp_size,
            .uncomp_size = uncomp_size,
            .local_header_offset = local_offset,
            .method = method,
        });
    }

    uint32_t cd_offset = static_cast<uint32_t>(zip.size());
    for (const auto& cd : cd_headers) {
        // Central directory header: 0x02014b50
        write_u32(zip, 0x02014b50);
        write_u16(zip, 20); // version made by
        write_u16(zip, 20); // version needed
        write_u16(zip, 0x0800); // UTF-8
        write_u16(zip, cd.method);
        write_u16(zip, 0);
        write_u16(zip, 0);
        write_u32(zip, cd.crc);
        write_u32(zip, cd.comp_size);
        write_u32(zip, cd.uncomp_size);
        write_u16(zip, static_cast<uint16_t>(cd.path.size()));
        write_u16(zip, 0); // extra len
        write_u16(zip, 0); // comment len
        write_u16(zip, 0); // disk num
        write_u16(zip, 0); // internal attr
        write_u32(zip, 0); // external attr
        write_u32(zip, cd.local_header_offset);
        zip.append(cd.path);
    }
    uint32_t cd_size = static_cast<uint32_t>(zip.size() - cd_offset);

    // End of central directory record: 0x06054b50
    write_u32(zip, 0x06054b50);
    write_u16(zip, 0); // disk num
    write_u16(zip, 0); // start disk
    write_u16(zip, static_cast<uint16_t>(cd_headers.size()));
    write_u16(zip, static_cast<uint16_t>(cd_headers.size()));
    write_u32(zip, cd_size);
    write_u32(zip, cd_offset);
    write_u16(zip, 0); // comment len

    return zip;
}

std::string normalize_rel_path(std::string_view p) {
    while (!p.empty() && (p.front() == '/' || p.front() == '\\' || std::isspace(static_cast<unsigned char>(p.front())))) {
        p.remove_prefix(1);
    }
    while (!p.empty() && (p.back() == '/' || p.back() == '\\' || std::isspace(static_cast<unsigned char>(p.back())))) {
        p.remove_suffix(1);
    }
    return std::string(p);
}

bool has_path_traversal(std::string_view p) {
    if (p.find("..") != std::string_view::npos) return true;
    return false;
}

std::string derive_title(std::string_view content, std::string_view path) {
    std::string text(content);
    std::istringstream stream(text);
    std::string line;
    while (std::getline(stream, line)) {
        // Trim leading whitespace
        size_t start = line.find_first_not_of(" \t\r\n");
        if (start != std::string::npos && line.compare(start, 2, "# ") == 0) {
            std::string heading = line.substr(start + 2);
            // Trim trailing
            size_t end = heading.find_last_not_of(" \t\r\n");
            if (end != std::string::npos) {
                return heading.substr(0, end + 1);
            }
        }
    }

    // 2. Derive from filename
    std::filesystem::path fp(path);
    std::string stem = fp.stem().string();
    if (!stem.empty()) {
        stem[0] = static_cast<char>(std::toupper(static_cast<unsigned char>(stem[0])));
        return stem;
    }
    return "Untitled";
}

std::string to_lower_string(std::string_view s) {
    std::string res;
    res.reserve(s.size());
    for (char c : s) {
        res.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));
    }
    return res;
}

bool is_binary_path(std::string_view path) {
    std::string lower_path = to_lower_string(path);
    // Check known binary extensions (e.g. PDF, images, media, archives, office docs)
    return (lower_path.ends_with(".pdf") ||
            lower_path.ends_with(".png") ||
            lower_path.ends_with(".jpg") ||
            lower_path.ends_with(".jpeg") ||
            lower_path.ends_with(".gif") ||
            lower_path.ends_with(".webp") ||
            lower_path.ends_with(".ico") ||
            lower_path.ends_with(".bmp") ||
            lower_path.ends_with(".tiff") ||
            lower_path.ends_with(".tif") ||
            lower_path.ends_with(".zip") ||
            lower_path.ends_with(".tar") ||
            lower_path.ends_with(".gz") ||
            lower_path.ends_with(".tgz") ||
            lower_path.ends_with(".bz2") ||
            lower_path.ends_with(".xz") ||
            lower_path.ends_with(".7z") ||
            lower_path.ends_with(".rar") ||
            lower_path.ends_with(".mp4") ||
            lower_path.ends_with(".webm") ||
            lower_path.ends_with(".mp3") ||
            lower_path.ends_with(".wav") ||
            lower_path.ends_with(".ogg") ||
            lower_path.ends_with(".flac") ||
            lower_path.ends_with(".avi") ||
            lower_path.ends_with(".mov") ||
            lower_path.ends_with(".mkv") ||
            lower_path.ends_with(".bin") ||
            lower_path.ends_with(".exe") ||
            lower_path.ends_with(".dll") ||
            lower_path.ends_with(".so") ||
            lower_path.ends_with(".dylib") ||
            lower_path.ends_with(".iso") ||
            lower_path.ends_with(".doc") ||
            lower_path.ends_with(".docx") ||
            lower_path.ends_with(".xls") ||
            lower_path.ends_with(".xlsx") ||
            lower_path.ends_with(".ppt") ||
            lower_path.ends_with(".pptx") ||
            lower_path.ends_with(".woff") ||
            lower_path.ends_with(".woff2") ||
            lower_path.ends_with(".ttf") ||
            lower_path.ends_with(".otf") ||
            lower_path.ends_with(".eot"));
}

bool is_binary_document(const DocumentRecord& doc) {
    if (doc.is_bundle) return false;
    if (is_binary_path(doc.path)) return true;

    // Check if content has null bytes or is not valid UTF-8
    if (doc.content.find('\0') != std::string::npos || !is_valid_utf8(doc.content)) {
        return true;
    }

    return false;
}

std::string escape_ilike_pattern(std::string_view query) {
    std::string escaped;
    escaped.reserve(query.size() * 2);
    for (char c : query) {
        if (c == '%' || c == '_' || c == '\\') {
            escaped.push_back('\\');
        }
        escaped.push_back(c);
    }
    return escaped;
}

struct ParsedPathQuery {
    std::vector<std::string> segments;
    bool has_slash = false;
    bool trailing_slash = false;
};

ParsedPathQuery parse_path_query(std::string_view query) {
    ParsedPathQuery parsed;
    parsed.has_slash = query.find('/') != std::string_view::npos;
    parsed.trailing_slash = !query.empty() && query.back() == '/';

    size_t start = 0;
    while (start < query.size()) {
        size_t slash = query.find('/', start);
        size_t end = (slash == std::string_view::npos) ? query.size() : slash;
        if (end > start) {
            parsed.segments.emplace_back(query.substr(start, end - start));
        }
        if (slash == std::string_view::npos) {
            break;
        }
        start = slash + 1;
    }
    return parsed;
}

size_t levenshtein_distance(std::string_view s1, std::string_view s2) {
    const size_t m = s1.size();
    const size_t n = s2.size();
    if (m == 0) return n;
    if (n == 0) return m;

    std::vector<size_t> dp0(n + 1);
    std::vector<size_t> dp1(n + 1);

    for (size_t j = 0; j <= n; ++j) dp0[j] = j;

    for (size_t i = 1; i <= m; ++i) {
        dp1[0] = i;
        for (size_t j = 1; j <= n; ++j) {
            char c1 = static_cast<char>(std::tolower(static_cast<unsigned char>(s1[i - 1])));
            char c2 = static_cast<char>(std::tolower(static_cast<unsigned char>(s2[j - 1])));
            size_t cost = (c1 == c2) ? 0 : 1;
            dp1[j] = std::min({ dp0[j] + 1, dp1[j - 1] + 1, dp0[j - 1] + cost });
        }
        dp0 = dp1;
    }
    return dp0[n];
}

template <typename MatcherFn>
std::string transform_markdown_wikilinks(std::string_view content, MatcherFn&& match_and_replace) {
    std::string result;
    result.reserve(content.size());

    size_t i = 0;
    const size_t n = content.size();

    bool in_fenced_code = false;
    std::string fence_delim;

    while (i < n) {
        // 1. Check for fenced code block at line start
        bool is_line_start = (i == 0 || content[i - 1] == '\n');
        if (is_line_start) {
            size_t sp = i;
            while (sp < n && sp < i + 3 && content[sp] == ' ') sp++;
            if (sp + 2 < n) {
                char fchar = content[sp];
                if (fchar == '`' || fchar == '~') {
                    size_t fcount = 0;
                    while (sp + fcount < n && content[sp + fcount] == fchar) {
                        fcount++;
                    }
                    if (fcount >= 3) {
                        std::string current_fence = std::string(fcount, fchar);
                        if (!in_fenced_code) {
                            in_fenced_code = true;
                            fence_delim = current_fence;
                        } else if (fchar == fence_delim[0] && fcount >= fence_delim.size()) {
                            size_t eol = sp + fcount;
                            while (eol < n && content[eol] != '\n' && (content[eol] == ' ' || content[eol] == '\t')) {
                                eol++;
                            }
                            if (eol == n || content[eol] == '\n' || content[eol] == '\r') {
                                in_fenced_code = false;
                                fence_delim.clear();
                            }
                        }
                    }
                }
            }
        }

        if (in_fenced_code) {
            result.push_back(content[i++]);
            continue;
        }

        // 2. Check for inline code `...`
        if (content[i] == '`') {
            size_t tick_count = 0;
            while (i + tick_count < n && content[i + tick_count] == '`') {
                tick_count++;
            }
            std::string ticks = std::string(tick_count, '`');
            result.append(ticks);
            i += tick_count;
            size_t close_pos = content.find(ticks, i);
            if (close_pos != std::string_view::npos) {
                result.append(content.substr(i, close_pos + tick_count - i));
                i = close_pos + tick_count;
            }
            continue;
        }

        // 3. Check for wikilink: "![[" or "[["
        bool is_embed = (content[i] == '!' && i + 2 < n && content[i + 1] == '[' && content[i + 2] == '[');
        bool is_link = (!is_embed && content[i] == '[' && i + 1 < n && content[i + 1] == '[');

        if (is_embed || is_link) {
            size_t open_pos = is_embed ? (i + 1) : i; // points to first '[' of "[["
            size_t start_inner = open_pos + 2;
            size_t close_pos = content.find("]]", start_inner);

            // Ensure closing ]] is on the same line
            size_t next_nl = content.find('\n', start_inner);
            if (close_pos != std::string_view::npos && (next_nl == std::string_view::npos || close_pos < next_nl)) {
                std::string_view inner = content.substr(start_inner, close_pos - start_inner);
                size_t pipe_pos = inner.find('|');
                std::string_view target_view = (pipe_pos != std::string_view::npos) ? inner.substr(0, pipe_pos) : inner;
                std::string_view label_view = (pipe_pos != std::string_view::npos) ? inner.substr(pipe_pos) : std::string_view{};

                size_t hash_pos = target_view.find('#');
                std::string_view doc_view = (hash_pos != std::string_view::npos) ? target_view.substr(0, hash_pos) : target_view;
                std::string_view anchor_view = (hash_pos != std::string_view::npos) ? target_view.substr(hash_pos) : std::string_view{};

                size_t first = doc_view.find_first_not_of(" \t");
                size_t last = doc_view.find_last_not_of(" \t");

                if (first != std::string_view::npos) {
                    std::string leading_ws(doc_view.substr(0, first));
                    std::string trailing_ws(doc_view.substr(last + 1));
                    std::string clean_doc(doc_view.substr(first, last - first + 1));

                    auto replaced_doc = match_and_replace(clean_doc);
                    if (replaced_doc.has_value()) {
                        if (is_embed) result.push_back('!');
                        result.append("[[");
                        result.append(leading_ws);
                        result.append(*replaced_doc);
                        result.append(trailing_ws);
                        result.append(anchor_view);
                        result.append(label_view);
                        result.append("]]");
                        i = close_pos + 2;
                        continue;
                    }
                }

                // If not replaced, copy original wikilink verbatim to avoid inner rescan
                size_t full_len = (close_pos + 2) - i;
                result.append(content.substr(i, full_len));
                i = close_pos + 2;
                continue;
            }
        }

        result.push_back(content[i++]);
    }
    return result;
}

} // namespace

std::string update_markdown_wikilinks(
    std::string_view content,
    const std::string& ref_doc_path,
    const std::string& old_doc_path,
    const std::string& new_doc_path
) {
    std::string norm_old = old_doc_path;
    while (!norm_old.empty() && (norm_old.front() == '/' || norm_old.front() == '\\')) norm_old.erase(0, 1);
    std::string norm_new = new_doc_path;
    while (!norm_new.empty() && (norm_new.front() == '/' || norm_new.front() == '\\')) norm_new.erase(0, 1);

    if (norm_old.empty() || norm_new.empty() || norm_old == norm_new) {
        return std::string(content);
    }

    std::filesystem::path old_p(norm_old);
    std::filesystem::path new_p(norm_new);

    std::string old_filename = old_p.filename().string();
    std::string new_filename = new_p.filename().string();

    std::string old_stem = old_p.stem().string();
    std::string new_stem = new_p.stem().string();

    if (norm_old.ends_with(".bundle")) {
        old_stem = old_filename.substr(0, old_filename.length() - 7);
    }
    if (norm_new.ends_with(".bundle")) {
        new_stem = new_filename.substr(0, new_filename.length() - 7);
    }

    std::string old_dir = old_p.parent_path().string();
    if (old_dir == ".") old_dir = "";
    std::string new_dir = new_p.parent_path().string();
    if (new_dir == ".") new_dir = "";

    std::string old_path_no_ext = old_dir.empty() ? old_stem : (old_dir + "/" + old_stem);
    std::string new_path_no_ext = new_dir.empty() ? new_stem : (new_dir + "/" + new_stem);

    auto iequals = [](std::string_view a, std::string_view b) -> bool {
        if (a.size() != b.size()) return false;
        for (size_t idx = 0; idx < a.size(); ++idx) {
            if (std::tolower(static_cast<unsigned char>(a[idx])) !=
                std::tolower(static_cast<unsigned char>(b[idx]))) {
                return false;
            }
        }
        return true;
    };

    auto url_decode = [](std::string_view str) -> std::string {
        std::string dec;
        dec.reserve(str.size());
        for (size_t idx = 0; idx < str.size(); ++idx) {
            if (str[idx] == '%' && idx + 2 < str.size()) {
                auto hex_val = [](int c) -> int {
                    if (c >= '0' && c <= '9') return c - '0';
                    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
                    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
                    return -1;
                };
                int v1 = hex_val(str[idx + 1]);
                int v2 = hex_val(str[idx + 2]);
                if (v1 >= 0 && v2 >= 0) {
                    dec.push_back(static_cast<char>((v1 << 4) | v2));
                    idx += 2;
                    continue;
                }
            }
            dec.push_back(str[idx]);
        }
        return dec;
    };

    auto match_and_replace = [&](const std::string& raw_doc) -> std::optional<std::string> {
        std::string doc = raw_doc;
        bool has_dot_slash = false;
        if (doc.starts_with("./")) {
            has_dot_slash = true;
            doc = doc.substr(2);
        }

        std::string decoded = url_decode(doc);
        bool is_encoded = (decoded != doc);

        std::string replacement;
        bool matched = false;

        // 1. Full path match (e.g. "guides/intro.md")
        if (iequals(doc, norm_old) || iequals(decoded, norm_old)) {
            replacement = norm_new;
            matched = true;
        }
        // 2. Path without extension match (e.g. "guides/intro")
        else if (iequals(doc, old_path_no_ext) || iequals(decoded, old_path_no_ext)) {
            replacement = new_path_no_ext;
            matched = true;
        }
        // 3. Filename match (e.g. "intro.md")
        else if (iequals(doc, old_filename) || iequals(decoded, old_filename)) {
            if (old_dir == new_dir) {
                replacement = new_filename;
            } else {
                replacement = norm_new;
            }
            matched = true;
        }
        // 4. Stem match (e.g. "intro")
        else if (iequals(doc, old_stem) || iequals(decoded, old_stem)) {
            replacement = new_stem;
            matched = true;
        }
        // 5. Relative path from ref_doc's directory
        else if (!ref_doc_path.empty()) {
            std::filesystem::path ref_p(ref_doc_path);
            std::string ref_dir = ref_p.parent_path().string();
            if (ref_dir == ".") ref_dir = "";

            if (!ref_dir.empty()) {
                std::error_code ec;
                std::filesystem::path cand_p = std::filesystem::path(ref_dir) / doc;
                std::string cand_norm = std::filesystem::weakly_canonical(cand_p, ec).lexically_normal().string();
                while (!cand_norm.empty() && cand_norm.front() == '/') cand_norm.erase(0, 1);

                if (!ec && (iequals(cand_norm, norm_old) || iequals(cand_norm, old_path_no_ext))) {
                    bool keep_no_ext = iequals(cand_norm, old_path_no_ext);
                    std::filesystem::path target_p = keep_no_ext ? std::filesystem::path(new_path_no_ext) : std::filesystem::path(norm_new);
                    std::filesystem::path rel_new = std::filesystem::relative(target_p, ref_dir, ec);
                    if (!ec && !rel_new.empty()) {
                        replacement = rel_new.string();
                        matched = true;
                    }
                }
            }
        }

        if (!matched) {
            return std::nullopt;
        }

        if (is_encoded && replacement.find(' ') != std::string::npos) {
            std::string enc;
            for (char c : replacement) {
                if (c == ' ') enc += "%20";
                else enc += c;
            }
            replacement = enc;
        }

        if (has_dot_slash) {
            replacement = "./" + replacement;
        }

        return replacement;
    };

    return transform_markdown_wikilinks(content, match_and_replace);
}

std::string update_markdown_wikilinks_for_directory(
    std::string_view content,
    const std::string& old_dir_path,
    const std::string& new_dir_path
) {
    std::string norm_old = old_dir_path;
    while (!norm_old.empty() && (norm_old.front() == '/' || norm_old.front() == '\\')) norm_old.erase(0, 1);
    while (!norm_old.empty() && (norm_old.back() == '/' || norm_old.back() == '\\')) norm_old.pop_back();

    std::string norm_new = new_dir_path;
    while (!norm_new.empty() && (norm_new.front() == '/' || norm_new.front() == '\\')) norm_new.erase(0, 1);
    while (!norm_new.empty() && (norm_new.back() == '/' || norm_new.back() == '\\')) norm_new.pop_back();

    if (norm_old.empty() || norm_new.empty() || norm_old == norm_new) {
        return std::string(content);
    }

    std::string old_prefix = norm_old + "/";
    std::string new_prefix = norm_new + "/";

    auto iequals = [](std::string_view a, std::string_view b) -> bool {
        if (a.size() != b.size()) return false;
        for (size_t idx = 0; idx < a.size(); ++idx) {
            if (std::tolower(static_cast<unsigned char>(a[idx])) !=
                std::tolower(static_cast<unsigned char>(b[idx]))) {
                return false;
            }
        }
        return true;
    };

    auto istarts_with = [&](std::string_view str, std::string_view prefix) -> bool {
        if (str.size() < prefix.size()) return false;
        return iequals(str.substr(0, prefix.size()), prefix);
    };

    auto match_and_replace = [&](const std::string& raw_doc) -> std::optional<std::string> {
        std::string doc = raw_doc;
        bool has_dot_slash = false;
        if (doc.starts_with("./")) {
            has_dot_slash = true;
            doc = doc.substr(2);
        }

        if (istarts_with(doc, old_prefix)) {
            std::string replaced = new_prefix + doc.substr(old_prefix.size());
            if (has_dot_slash) replaced = "./" + replaced;
            return replaced;
        }

        return std::nullopt;
    };

    return transform_markdown_wikilinks(content, match_and_replace);
}

DocumentService::DocumentService(
    std::shared_ptr<db::ConnectionPool> db_pool,
    std::shared_ptr<storage::IStorageBackend> storage
) : db_pool_(std::move(db_pool)),
    storage_(std::move(storage)) {}

Result<db::AccessLevel> DocumentService::check_access(
    const auth::UserIdentity& user,
    const std::string& document_id,
    const std::string& fs_path
) {
    if (user.is_system_admin) {
        return db::AccessLevel::Admin;
    }

    if (!db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    return db::PermissionEngine::check_permission(
        conn_res->get(),
        user.user_id,
        document_id,
        fs_path
    );
}

Result<DocumentRecord> DocumentService::create_document(
    const CreateDocumentRequest& req,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::IoError);
    }

    std::string norm_path = normalize_rel_path(req.path);
    if (norm_path.empty() || has_path_traversal(norm_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    bool is_bundle = req.is_bundle || norm_path.ends_with(".bundle");
    if (is_bundle && !norm_path.ends_with(".bundle")) {
        norm_path += ".bundle";
    } else if (!is_bundle && !norm_path.ends_with(".md")) {
        norm_path += ".md";
    }

    // Check directory permission
    std::filesystem::path fp(norm_path);
    std::string parent_dir = fp.parent_path().string();
    if (parent_dir == ".") parent_dir = "";
    auto access_res = check_access(user, "", parent_dir);
    if (!access_res.has_value()) {
        return std::unexpected(access_res.error());
    }
    if (access_res.value() < db::AccessLevel::Edit) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    // Check if document already exists in storage
    auto exists_res = storage_->exists(norm_path);
    if (exists_res.has_value() && exists_res.value()) {
        return std::unexpected(ErrorCode::AlreadyExists);
    }

    // Determine title
    std::string title = req.title.empty() ? derive_title(req.content, norm_path) : req.title;

    // Write file to storage
    std::string content_file = is_bundle ? (norm_path + "/index.md") : norm_path;
    auto write_res = storage_->write_file(content_file, req.content, true);
    if (!write_res.has_value()) {
        return std::unexpected(write_res.error());
    }

    if (is_bundle) {
        auto dir_res = storage_->create_directory(norm_path + "/images");
        (void)dir_res;
    }

    // Insert metadata into PostgreSQL
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());

        std::string owner_id = user.user_id;
        std::string owner_team_id = "";
        if (!parent_dir.empty()) {
            auto p_rows = tx.exec_params(
                "SELECT owner_user_id::text, owner_team_id::text FROM directory_metadata WHERE directory_path = $1",
                parent_dir
            );
            if (!p_rows.empty()) {
                if (!p_rows[0][0].is_null()) owner_id = p_rows[0][0].as<std::string>();
                if (!p_rows[0][1].is_null()) owner_team_id = p_rows[0][1].as<std::string>();
            }
        }

        std::string query =
            "INSERT INTO documents (fs_path, title, owner_user_id, owner_team_id, number_headers) "
            "VALUES ($1, $2, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5) "
            "RETURNING id, fs_path, title, COALESCE(owner_user_id::text, ''), "
            "          COALESCE(number_headers, false), "
            "          TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "          TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');";

        auto row = tx.exec_params(query, norm_path, title, owner_id, owner_team_id, req.number_headers);
        if (row.empty()) {
            return std::unexpected(ErrorCode::DatabaseError);
        }

        DocumentRecord doc{
            .id = row[0][0].as<std::string>(),
            .path = row[0][1].as<std::string>(),
            .title = row[0][2].as<std::string>(),
            .content = req.content,
            .is_bundle = is_bundle,
            .owner_user_id = row[0][3].as<std::string>(),
            .number_headers = row[0][4].as<bool>(),
            .created_at = row[0][5].as<std::string>(),
            .updated_at = row[0][6].as<std::string>()
        };

        // Record initial Revision 1
        std::string author = user.display_name.empty() ? user.username : user.display_name;
        if (author.empty()) author = "Author";
        const char* llm_model_ptr = req.llm_model.has_value() ? req.llm_model->c_str() : nullptr;
        if (!user.user_id.empty() && is_valid_uuid(user.user_id)) {
            tx.exec_params(
                "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content, llm_model) "
                "VALUES ($1::uuid, 1, $2::uuid, $3, $4, $5);",
                doc.id, user.user_id, author, req.content, llm_model_ptr
            );
        } else {
            tx.exec_params(
                "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content, llm_model) "
                "VALUES ($1::uuid, 1, NULL, $2, $3, $4);",
                doc.id, author, req.content, llm_model_ptr
            );
        }

        reconcile_document_mentions(tx, doc.id, user.user_id, req.content);
        reconcile_document_tags(tx, doc.id, req.content);
        reconcile_document_tasks(tx, doc.id, req.content);
        reconcile_document_links(tx, doc.id, req.content);
        reconcile_document_search_index(tx, doc.id, req.content);

        tx.commit();
        return doc;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] create_document DB insert failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::string> DocumentService::create_directory(
    const std::string& relative_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::IoError);
    }

    std::string norm_path = normalize_rel_path(relative_path);
    if (norm_path.empty() || has_path_traversal(norm_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    std::filesystem::path fp(norm_path);
    std::string parent_dir = fp.parent_path().string();
    if (parent_dir == ".") parent_dir = "";
    auto access_res = check_access(user, "", parent_dir);
    if (!access_res.has_value()) {
        return std::unexpected(access_res.error());
    }
    if (access_res.value() < db::AccessLevel::Edit) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    auto dir_res = storage_->create_directory(norm_path);
    if (!dir_res.has_value()) {
        return std::unexpected(dir_res.error());
    }

    auto conn_res = db_pool_->acquire();
    if (conn_res.has_value()) {
        try {
            pqxx::work tx(conn_res->get());
            std::string owner_id = user.user_id;
            std::string owner_team_id = "";
            if (!parent_dir.empty()) {
                auto p_rows = tx.exec_params(
                    "SELECT owner_user_id::text, owner_team_id::text FROM directory_metadata WHERE directory_path = $1",
                    parent_dir
                );
                if (!p_rows.empty()) {
                    if (!p_rows[0][0].is_null()) owner_id = p_rows[0][0].as<std::string>();
                    if (!p_rows[0][1].is_null()) owner_team_id = p_rows[0][1].as<std::string>();
                }
            }
            tx.exec_params(
                R"(
                INSERT INTO directory_metadata (directory_path, owner_user_id, owner_team_id)
                VALUES ($1, NULLIF($2, '')::uuid, NULLIF($3, '')::uuid)
                ON CONFLICT (directory_path) DO UPDATE SET updated_at = NOW();
                )",
                norm_path,
                owner_id,
                owner_team_id
            );
            tx.commit();
        } catch (const std::exception& e) {
            std::cerr << "[WARN] Failed to record directory_metadata: " << e.what() << "\n";
        }
    }

    return norm_path;
}

Result<std::string> DocumentService::rename_directory(
    const std::string& old_path,
    const std::string& new_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::IoError);
    }

    std::string norm_old = normalize_rel_path(old_path);
    std::string norm_new = normalize_rel_path(new_path);

    if (norm_old.empty() || norm_new.empty() ||
        has_path_traversal(norm_old) || has_path_traversal(norm_new)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    if (norm_old == norm_new) {
        return norm_new;
    }

    // A directory cannot be moved into a subdirectory of itself
    if (norm_new.starts_with(norm_old + "/")) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    // Check old directory exists and is a directory
    auto info_res = storage_->get_node_info(norm_old);
    if (!info_res.has_value()) {
        return std::unexpected(info_res.error());
    }
    if (!info_res->is_directory) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    // Check if new path already exists
    auto exists_res = storage_->exists(norm_new);
    if (exists_res.has_value() && exists_res.value()) {
        return std::unexpected(ErrorCode::AlreadyExists);
    }

    // Check permissions
    auto access_old = check_access(user, "", norm_old);
    if (!access_old.has_value() || access_old.value() < db::AccessLevel::Edit) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    std::filesystem::path fp_new(norm_new);
    std::string new_parent = fp_new.parent_path().string();
    if (new_parent == ".") new_parent = "";
    auto access_new = check_access(user, "", new_parent);
    if (!access_new.has_value() || access_new.value() < db::AccessLevel::Edit) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    // Perform storage move
    auto move_res = storage_->move_node(norm_old, norm_new);
    if (!move_res.has_value()) {
        return std::unexpected(move_res.error());
    }

    // Update database records in transaction
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());

        // Update documents table (exact match or children)
        tx.exec_params(
            R"(
            UPDATE documents
            SET fs_path = $2 || SUBSTRING(fs_path FROM LENGTH($1) + 1),
                updated_at = NOW()
            WHERE fs_path = $1 OR starts_with(fs_path, $1 || '/');
            )",
            norm_old,
            norm_new
        );

        // Update directory permissions
        tx.exec_params(
            R"(
            UPDATE permissions
            SET directory_path = $2 || SUBSTRING(directory_path FROM LENGTH($1) + 1)
            WHERE target_type = 'DIRECTORY'
              AND (directory_path = $1 OR starts_with(directory_path, $1 || '/'));
            )",
            norm_old,
            norm_new
        );

        // Update directory_metadata
        tx.exec_params(
            R"(
            UPDATE directory_metadata
            SET directory_path = $2 || SUBSTRING(directory_path FROM LENGTH($1) + 1),
                updated_at = NOW()
            WHERE directory_path = $1 OR starts_with(directory_path, $1 || '/');
            )",
            norm_old,
            norm_new
        );

        tx.commit();

        // Automatically update wikilinks referencing old directory prefix across the workspace
        update_referencing_wikilinks_for_dir(norm_old, norm_new, user);
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] rename_directory DB update failed: " << e.what() << "\n";
        // Attempt rollback storage move
        storage_->move_node(norm_new, norm_old);
        return std::unexpected(ErrorCode::DatabaseError);
    }

    return norm_new;
}

Result<std::string> DocumentService::delete_directory(
    const std::string& relative_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::IoError);
    }

    std::string norm_path = normalize_rel_path(relative_path);
    if (norm_path.empty() || has_path_traversal(norm_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    // Check directory exists and is a directory
    auto info_res = storage_->get_node_info(norm_path);
    if (!info_res.has_value()) {
        return std::unexpected(info_res.error());
    }
    if (!info_res->is_directory) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    // Check permission
    auto access_res = check_access(user, "", norm_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Edit) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    // Perform storage soft-delete to trash
    auto trash_res = storage_->delete_to_trash(norm_path);
    if (!trash_res.has_value()) {
        return std::unexpected(trash_res.error());
    }

    std::string trash_id = trash_res.value();

    // Clean up DB records
    auto conn_res = db_pool_->acquire();
    if (conn_res.has_value()) {
        try {
            pqxx::work tx(conn_res->get());

            // Find all documents inside directory
            auto doc_rows = tx.exec_params(
                "SELECT id::text FROM documents WHERE fs_path = $1 OR starts_with(fs_path, $1 || '/');",
                norm_path
            );

            // Clean up CRDT state for each doc
            for (const auto& r : doc_rows) {
                storage_->delete_crdt_state(r[0].as<std::string>());
            }

            // Delete documents (cascades to permissions, comments, tasks, suggestions)
            tx.exec_params(
                "DELETE FROM documents WHERE fs_path = $1 OR starts_with(fs_path, $1 || '/');",
                norm_path
            );

            // Delete directory permissions
            tx.exec_params(
                "DELETE FROM permissions WHERE target_type = 'DIRECTORY' AND (directory_path = $1 OR starts_with(directory_path, $1 || '/'));",
                norm_path
            );

            // Delete directory metadata
            tx.exec_params(
                "DELETE FROM directory_metadata WHERE directory_path = $1 OR starts_with(directory_path, $1 || '/');",
                norm_path
            );

            tx.commit();
        } catch (const std::exception& e) {
            std::cerr << "[ERROR] delete_directory DB cleanup failed: " << e.what() << "\n";
            return std::unexpected(ErrorCode::DatabaseError);
        }
    }

    return trash_id;
}

Result<DocumentRecord> DocumentService::get_document_by_id(
    const std::string& doc_id,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    if (!is_valid_uuid(doc_id)) {
        // If not a canonical UUID, fallback to resolution by filesystem path
        return get_document_by_path(doc_id, user);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::read_transaction tx(conn_res->get());

        std::string query =
            "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
            "       COALESCE(number_headers, false), "
            "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
            "FROM documents WHERE id = $1::uuid;";

        auto rows = tx.exec_params(query, doc_id);
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        auto r = rows[0];
        std::string fs_path = r[1].as<std::string>();

        // Check permission
        auto access_res = check_access(user, doc_id, fs_path);
        if (!access_res.has_value()) {
            return std::unexpected(access_res.error());
        }
        if (access_res.value() < db::AccessLevel::Read) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        bool is_bundle = fs_path.ends_with(".bundle") && storage_->is_bundle(fs_path).value_or(false);
        std::string content_path = is_bundle ? (fs_path + "/index.md") : fs_path;

        auto read_res = storage_->read_file(content_path);
        std::string content = read_res.has_value() ? read_res.value() : "";

        return DocumentRecord{
            .id = r[0].as<std::string>(),
            .path = fs_path,
            .title = r[2].as<std::string>(),
            .content = std::move(content),
            .is_bundle = is_bundle,
            .owner_user_id = r[3].as<std::string>(),
            .number_headers = r[4].as<bool>(),
            .created_at = r[5].as<std::string>(),
            .updated_at = r[6].as<std::string>()
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] get_document_by_id failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<DocumentRecord> DocumentService::get_document_by_path(
    const std::string& relative_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    // Strip anchor if present (e.g., "target#heading")
    std::string clean_path = relative_path;
    auto hash_idx = clean_path.find('#');
    if (hash_idx != std::string::npos) {
        clean_path = clean_path.substr(0, hash_idx);
    }
    std::string norm_path = normalize_rel_path(clean_path);
    if (norm_path.empty() || has_path_traversal(norm_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    std::filesystem::path fp(norm_path);
    std::string basename = fp.filename().string();
    std::string stem = fp.stem().string();

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());

        auto validate_and_purge_dir_rows = [&](pqxx::result& r_set) {
            if (r_set.empty()) return;
            std::string existing_fs = r_set[0][1].as<std::string>();
            auto info_res = storage_->get_node_info(existing_fs);
            if (info_res.has_value() && info_res->is_directory && !existing_fs.ends_with(".bundle")) {
                // Stale directory row in documents table! Purge it.
                tx.exec_params("DELETE FROM documents WHERE id = $1::uuid;", r_set[0][0].as<std::string>());
                r_set = pqxx::result();
            }
        };

        // 1. Exact fs_path match
        auto rows = tx.exec_params(
            "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
            "       COALESCE(number_headers, false), "
            "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
            "FROM documents WHERE fs_path = $1;",
            norm_path
        );
        validate_and_purge_dir_rows(rows);

        // 2. Exact fs_path with .md or .bundle extension or folder note resolution (<dir>/<basename>.md or <dir>/index.md)
        if (rows.empty() && !norm_path.ends_with(".md") && !norm_path.ends_with(".bundle")) {
            rows = tx.exec_params(
                "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
                "       COALESCE(number_headers, false), "
                "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM documents "
                "WHERE fs_path = $1 "
                "   OR fs_path = $2 "
                "   OR fs_path = $3 "
                "   OR fs_path = $4 "
                "ORDER BY CASE "
                "   WHEN fs_path = $1 THEN 1 "
                "   WHEN fs_path = $2 THEN 2 "
                "   WHEN fs_path = $3 THEN 3 "
                "   ELSE 4 "
                "END "
                "LIMIT 1;",
                norm_path + ".md",
                norm_path + ".bundle",
                norm_path + "/" + basename + ".md",
                norm_path + "/index.md"
            );
            validate_and_purge_dir_rows(rows);
        }

        // 3. Exact title match (norm_path or stem) on valid document files/bundles
        if (rows.empty()) {
            rows = tx.exec_params(
                "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
                "       COALESCE(number_headers, false), "
                "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM documents "
                "WHERE (title = $1 OR title = $2) "
                "  AND (fs_path LIKE '%.md' OR fs_path LIKE '%.bundle') "
                "LIMIT 1;",
                norm_path,
                stem
            );
            validate_and_purge_dir_rows(rows);
        }

        // 4. Vault-wide basename match (e.g. [[Test File Modified]] matches specs/Test File Modified.md)
        if (rows.empty()) {
            rows = tx.exec_params(
                "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
                "       COALESCE(number_headers, false), "
                "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM documents "
                "WHERE (fs_path LIKE '%.md' OR fs_path LIKE '%.bundle') "
                "  AND (fs_path = $1 "
                "   OR fs_path = $1 || '.md' "
                "   OR fs_path = $1 || '.bundle' "
                "   OR fs_path LIKE '%/' || $1 "
                "   OR fs_path LIKE '%/' || $1 || '.md' "
                "   OR fs_path LIKE '%/' || $1 || '.bundle' "
                "   OR fs_path = $2 "
                "   OR fs_path = $2 || '.md' "
                "   OR fs_path = $2 || '.bundle' "
                "   OR fs_path LIKE '%/' || $2 "
                "   OR fs_path LIKE '%/' || $2 || '.md' "
                "   OR fs_path LIKE '%/' || $2 || '.bundle') "
                "LIMIT 1;",
                basename,
                stem
            );
            validate_and_purge_dir_rows(rows);
        }

        // 5. Case-insensitive match on fs_path, basename, or title (ILIKE)
        if (rows.empty()) {
            rows = tx.exec_params(
                "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
                "       COALESCE(number_headers, false), "
                "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM documents "
                "WHERE (fs_path ILIKE '%.md' OR fs_path ILIKE '%.bundle') "
                "  AND (fs_path ILIKE $1 "
                "   OR fs_path ILIKE $1 || '.md' "
                "   OR fs_path ILIKE $1 || '.bundle' "
                "   OR fs_path ILIKE '%/' || $1 "
                "   OR fs_path ILIKE '%/' || $1 || '.md' "
                "   OR fs_path ILIKE '%/' || $1 || '.bundle' "
                "   OR fs_path ILIKE $2 "
                "   OR fs_path ILIKE $2 || '.md' "
                "   OR fs_path ILIKE $2 || '.bundle' "
                "   OR fs_path ILIKE '%/' || $2 "
                "   OR fs_path ILIKE '%/' || $2 || '.md' "
                "   OR fs_path ILIKE '%/' || $2 || '.bundle' "
                "   OR title ILIKE $1 "
                "   OR title ILIKE $2) "
                "LIMIT 1;",
                basename,
                stem
            );
            validate_and_purge_dir_rows(rows);
        }

        // 6. Typo-tolerant / fuzzy match across all existing documents (Levenshtein distance <= 2 or 3)
        if (rows.empty()) {
            auto all_docs = tx.exec(
                "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
                "       COALESCE(number_headers, false), "
                "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM documents "
                "WHERE fs_path LIKE '%.md' OR fs_path LIKE '%.bundle';"
            );

            size_t best_dist = std::numeric_limits<size_t>::max();
            std::string best_id;

            std::string needle1 = to_lower_string(stem);
            std::string needle2 = to_lower_string(norm_path);

            for (const auto& r : all_docs) {
                std::string doc_title = to_lower_string(r[2].as<std::string>());
                std::string doc_path = to_lower_string(r[1].as<std::string>());
                std::filesystem::path dfp(doc_path);
                std::string doc_stem = to_lower_string(dfp.stem().string());

                size_t d1 = levenshtein_distance(needle1, doc_stem);
                size_t d2 = levenshtein_distance(needle1, doc_title);
                size_t d3 = levenshtein_distance(needle2, doc_path);
                size_t min_d = std::min({d1, d2, d3});

                size_t max_allowed = (needle1.size() >= 10 || needle2.size() >= 10) ? 3 : 2;
                if (min_d <= max_allowed && min_d < best_dist) {
                    best_dist = min_d;
                    best_id = r[0].as<std::string>();
                }
            }

            if (!best_id.empty()) {
                rows = tx.exec_params(
                    "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
                    "       COALESCE(number_headers, false), "
                    "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                    "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                    "FROM documents WHERE id = $1::uuid;",
                    best_id
                );
                validate_and_purge_dir_rows(rows);
            }
        }

        std::string doc_id;
        std::string actual_fs_path;
        std::string title;
        std::string owner_user_id;
        bool number_headers = false;
        std::string created_at;
        std::string updated_at;

        if (rows.empty()) {
            // Check storage on disk (Auto-reconciliation)
            std::string disk_target_path = norm_path;
            auto info_res = storage_->get_node_info(disk_target_path);
            bool is_pure_dir = info_res.has_value() && info_res->is_directory && !disk_target_path.ends_with(".bundle");

            if (is_pure_dir) {
                // A pure directory is not a document; resolve to <dir>/<dir>.md or <dir>/index.md if present
                if (storage_->exists(disk_target_path + "/" + basename + ".md").value_or(false)) {
                    disk_target_path = disk_target_path + "/" + basename + ".md";
                } else if (storage_->exists(disk_target_path + "/index.md").value_or(false)) {
                    disk_target_path = disk_target_path + "/index.md";
                } else {
                    return std::unexpected(ErrorCode::NotFound);
                }
            } else if (!info_res.has_value()) {
                if (!disk_target_path.ends_with(".md") && storage_->exists(disk_target_path + ".md").value_or(false)) {
                    disk_target_path += ".md";
                } else if (!disk_target_path.ends_with(".bundle") && storage_->exists(disk_target_path + ".bundle").value_or(false)) {
                    disk_target_path += ".bundle";
                } else if (storage_->exists(disk_target_path + "/" + basename + ".md").value_or(false)) {
                    disk_target_path = disk_target_path + "/" + basename + ".md";
                } else if (storage_->exists(disk_target_path + "/index.md").value_or(false)) {
                    disk_target_path = disk_target_path + "/index.md";
                } else {
                    auto list_res = storage_->list_directory("", true);
                    if (list_res.has_value()) {
                        for (const auto& node : list_res.value()) {
                            if (node.is_directory && !node.is_bundle) continue;
                            std::filesystem::path np(node.relative_path);
                            if (np.filename().string() == basename ||
                                np.filename().string() == basename + ".md" ||
                                np.filename().string() == basename + ".bundle" ||
                                np.stem().string() == stem ||
                                to_lower_string(np.filename().string()) == to_lower_string(basename + ".md") ||
                                to_lower_string(np.filename().string()) == to_lower_string(basename + ".bundle") ||
                                to_lower_string(np.stem().string()) == to_lower_string(stem)) {
                                disk_target_path = node.relative_path;
                                break;
                            }
                        }
                    }
                }
            }

            auto final_info = storage_->get_node_info(disk_target_path);
            if (!final_info.has_value()) {
                return std::unexpected(ErrorCode::NotFound);
            }
            if (final_info->is_directory && !disk_target_path.ends_with(".bundle")) {
                return std::unexpected(ErrorCode::NotFound);
            }

            actual_fs_path = disk_target_path;
            bool is_bundle = disk_target_path.ends_with(".bundle") && storage_->is_bundle(actual_fs_path).value_or(false);
            std::string content_file = is_bundle ? (actual_fs_path + "/index.md") : actual_fs_path;
            auto content_res = storage_->read_file(content_file);
            std::string disk_content = content_res.has_value() ? content_res.value() : "";

            title = derive_title(disk_content, actual_fs_path);

            auto ins_rows = tx.exec_params(
                "INSERT INTO documents (fs_path, title, owner_user_id) "
                "VALUES ($1, $2, NULLIF($3, '')::uuid) "
                "ON CONFLICT (fs_path) DO UPDATE SET updated_at = NOW() "
                "RETURNING id, TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                "          TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
                actual_fs_path,
                title,
                user.user_id
            );
            doc_id = ins_rows[0][0].as<std::string>();
            created_at = ins_rows[0][1].as<std::string>();
            updated_at = ins_rows[0][2].as<std::string>();
            owner_user_id = user.user_id;
        } else {
            auto r = rows[0];
            doc_id = r[0].as<std::string>();
            actual_fs_path = r[1].as<std::string>();
            title = r[2].as<std::string>();
            owner_user_id = r[3].as<std::string>();
            number_headers = r[4].as<bool>();
            created_at = r[5].as<std::string>();
            updated_at = r[6].as<std::string>();
        }

        tx.commit();

        // Check permission
        auto access_res = check_access(user, doc_id, actual_fs_path);
        if (!access_res.has_value()) {
            return std::unexpected(access_res.error());
        }
        if (access_res.value() < db::AccessLevel::Read) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        bool is_bundle = actual_fs_path.ends_with(".bundle") && storage_->is_bundle(actual_fs_path).value_or(false);
        std::string content_file = is_bundle ? (actual_fs_path + "/index.md") : actual_fs_path;
        auto read_res = storage_->read_file(content_file);
        std::string content = read_res.has_value() ? read_res.value() : "";

        return DocumentRecord{
            .id = doc_id,
            .path = actual_fs_path,
            .title = title,
            .content = std::move(content),
            .is_bundle = is_bundle,
            .owner_user_id = owner_user_id,
            .number_headers = number_headers,
            .created_at = created_at,
            .updated_at = updated_at
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] get_document_by_path failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::string> DocumentService::get_document_raw(
    const std::string& doc_id,
    const auth::UserIdentity& user
) {
    auto doc_res = get_document_by_id(doc_id, user);
    if (!doc_res.has_value()) {
        return std::unexpected(doc_res.error());
    }
    return doc_res.value().content;
}

Result<DocumentRecord> DocumentService::update_document(
    const std::string& doc_id,
    std::optional<std::string> content,
    std::optional<std::string> title,
    const auth::UserIdentity& user,
    std::optional<bool> number_headers,
    const std::optional<std::string>& llm_model
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());

        auto rows = tx.exec_params(
            "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), COALESCE(number_headers, false) "
            "FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        auto r = rows[0];
        std::string fs_path = r[1].as<std::string>();
        std::string current_title = r[2].as<std::string>();
        std::string owner_id = r[3].as<std::string>();
        bool current_num_h = r[4].as<bool>();

        // Check permission
        auto access_res = check_access(user, doc_id, fs_path);
        if (!access_res.has_value()) {
            return std::unexpected(access_res.error());
        }
        if (access_res.value() < db::AccessLevel::Edit) {
            std::cout << "[WARN] [EDIT_REJECTED] Rejected update on document " << doc_id
                      << " for user '" << user.username << "': Access level "
                      << db::to_string(access_res.value()) << " < Edit\n";
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        bool is_bundle = storage_->is_bundle(fs_path).value_or(false);
        std::string content_file = is_bundle ? (fs_path + "/index.md") : fs_path;

        std::string final_content;
        if (content.has_value()) {
            final_content = *content;
            auto write_res = storage_->write_file(content_file, final_content, true);
            if (!write_res.has_value()) {
                std::cerr << "[ERROR] [SAVE] Failed to save document " << doc_id
                          << " to '" << content_file << "': " << to_string(write_res.error()) << "\n";
                return std::unexpected(write_res.error());
            }
        } else {
            auto read_res = storage_->read_file(content_file);
            final_content = read_res.has_value() ? read_res.value() : "";
        }

        std::string new_title = title.value_or(current_title);
        bool new_num_h = number_headers.value_or(current_num_h);

        auto up_rows = tx.exec_params(
            "UPDATE documents SET title = $2, number_headers = $3, updated_at = NOW() WHERE id = $1::uuid "
            "RETURNING TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "          TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
            doc_id,
            new_title,
            new_num_h
        );

        std::string created_at = up_rows[0][0].as<std::string>();
        std::string updated_at = up_rows[0][1].as<std::string>();

        // Record revision if content was updated
        if (content.has_value()) {
            auto rev_rows = tx.exec_params(
                "SELECT revision_number, content FROM document_revisions "
                "WHERE document_id = $1::uuid ORDER BY revision_number DESC LIMIT 1;",
                doc_id
            );

            bool needs_rev = true;
            int next_rev = 1;
            if (!rev_rows.empty()) {
                std::string last_content = rev_rows[0][1].as<std::string>();
                if (last_content == final_content) {
                    needs_rev = false;
                } else {
                    next_rev = rev_rows[0][0].as<int>() + 1;
                }
            }

            if (needs_rev) {
                std::string author = user.display_name.empty() ? user.username : user.display_name;
                if (author.empty()) author = "Editor";
                const char* llm_model_ptr = llm_model.has_value() ? llm_model->c_str() : nullptr;
                if (!user.user_id.empty() && is_valid_uuid(user.user_id)) {
                    tx.exec_params(
                        "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content, llm_model) "
                        "VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6);",
                        doc_id, next_rev, user.user_id, author, final_content, llm_model_ptr
                    );
                } else {
                    tx.exec_params(
                        "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content, llm_model) "
                        "VALUES ($1::uuid, $2, NULL, $3, $4, $5);",
                        doc_id, next_rev, author, final_content, llm_model_ptr
                    );
                }
            }
        }

        if (content.has_value()) {
            reconcile_document_mentions(tx, doc_id, user.user_id, final_content);
            reconcile_document_tags(tx, doc_id, final_content);
            reconcile_document_tasks(tx, doc_id, final_content);
            reconcile_document_links(tx, doc_id, final_content);
            reconcile_document_search_index(tx, doc_id, final_content);
        }

        tx.commit();

        std::cout << "[INFO] [SAVE] Successfully saved document " << doc_id
                  << " ('" << fs_path << "')\n";

        return DocumentRecord{
            .id = doc_id,
            .path = fs_path,
            .title = new_title,
            .content = std::move(final_content),
            .is_bundle = is_bundle,
            .owner_user_id = owner_id,
            .number_headers = new_num_h,
            .created_at = created_at,
            .updated_at = updated_at
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] update_document failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<DocumentRecord> DocumentService::move_document(
    const std::string& doc_id,
    const std::string& new_path,
    const auth::UserIdentity& user,
    std::optional<std::string> new_title
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string norm_new_path = normalize_rel_path(new_path);
    if (norm_new_path.empty() || has_path_traversal(norm_new_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());

        auto rows = tx.exec_params(
            "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), COALESCE(number_headers, false) "
            "FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        auto r = rows[0];
        std::string old_fs_path = r[1].as<std::string>();
        std::string title = r[2].as<std::string>();
        std::string owner_id = r[3].as<std::string>();
        bool num_h = r[4].as<bool>();

        // Check permission on old document
        auto access_old = check_access(user, doc_id, old_fs_path);
        if (!access_old.has_value() || access_old.value() < db::AccessLevel::Edit) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        // Check permission on destination directory
        std::filesystem::path fp(norm_new_path);
        std::string dest_dir = fp.parent_path().string();
        if (dest_dir == ".") dest_dir = "";
        auto access_new = check_access(user, "", dest_dir);
        if (!access_new.has_value() || access_new.value() < db::AccessLevel::Edit) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        // Move in storage
        auto move_res = storage_->move_node(old_fs_path, norm_new_path);
        if (!move_res.has_value()) {
            return std::unexpected(move_res.error());
        }

        // Determine updated title
        std::string target_title = new_title.value_or("");
        if (target_title.empty()) {
            std::filesystem::path old_fp(old_fs_path);
            std::filesystem::path new_fp(norm_new_path);
            if (old_fp.filename() != new_fp.filename()) {
                target_title = derive_title("", norm_new_path);
            } else {
                target_title = title;
            }
        }

        // Update database record
        auto up_rows = tx.exec_params(
            "UPDATE documents SET fs_path = $2, title = $3, updated_at = NOW() WHERE id = $1::uuid "
            "RETURNING TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "          TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
            doc_id,
            norm_new_path,
            target_title
        );

        std::string created_at = up_rows[0][0].as<std::string>();
        std::string updated_at = up_rows[0][1].as<std::string>();

        tx.exec_params(
            "UPDATE document_search_index "
            "SET tsv = setweight(to_tsvector('english', $2), 'A') || setweight(to_tsvector('english', left(content, 500000)), 'B') "
            "WHERE document_id = $1::uuid;",
            doc_id, target_title
        );

        tx.commit();

        bool is_bundle = storage_->is_bundle(norm_new_path).value_or(false);

        // Automatically update wikilinks referencing old_fs_path across the workspace
        std::vector<std::string> updated_referencing_docs;
        auto ref_res = update_referencing_wikilinks(old_fs_path, norm_new_path, user);
        if (ref_res.has_value()) {
            updated_referencing_docs = std::move(ref_res.value());
        }

        return DocumentRecord{
            .id = doc_id,
            .path = norm_new_path,
            .title = target_title,
            .content = "",
            .is_bundle = is_bundle,
            .owner_user_id = owner_id,
            .number_headers = num_h,
            .created_at = created_at,
            .updated_at = updated_at,
            .updated_referencing_docs = std::move(updated_referencing_docs)
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] move_document failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::vector<std::string>> DocumentService::update_referencing_wikilinks(
    const std::string& old_fs_path,
    const std::string& new_fs_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    std::vector<std::string> updated_doc_ids;

    try {
        pqxx::work tx(conn_res->get());

        std::string norm_old = old_fs_path;
        while (!norm_old.empty() && (norm_old.front() == '/' || norm_old.front() == '\\')) norm_old.erase(0, 1);
        std::string norm_new = new_fs_path;
        while (!norm_new.empty() && (norm_new.front() == '/' || norm_new.front() == '\\')) norm_new.erase(0, 1);

        if (norm_old.empty() || norm_new.empty() || norm_old == norm_new) {
            return updated_doc_ids;
        }

        std::filesystem::path old_p(norm_old);
        std::string old_filename = old_p.filename().string();
        std::string old_stem = old_p.stem().string();
        if (norm_old.ends_with(".bundle")) {
            old_stem = old_filename.substr(0, old_filename.length() - 7);
        }
        std::string old_dir = old_p.parent_path().string();
        if (old_dir == ".") old_dir = "";
        std::string old_path_no_ext = old_dir.empty() ? old_stem : (old_dir + "/" + old_stem);

        std::string lower_norm_old = norm_old;
        std::transform(lower_norm_old.begin(), lower_norm_old.end(), lower_norm_old.begin(),
                       [](unsigned char c){ return std::tolower(c); });
        std::string lower_path_no_ext = old_path_no_ext;
        std::transform(lower_path_no_ext.begin(), lower_path_no_ext.end(), lower_path_no_ext.begin(),
                       [](unsigned char c){ return std::tolower(c); });
        std::string lower_filename = old_filename;
        std::transform(lower_filename.begin(), lower_filename.end(), lower_filename.begin(),
                       [](unsigned char c){ return std::tolower(c); });
        std::string lower_stem = old_stem;
        std::transform(lower_stem.begin(), lower_stem.end(), lower_stem.begin(),
                       [](unsigned char c){ return std::tolower(c); });

        // Check if document_links table is populated
        auto cnt_rows = tx.exec("SELECT COUNT(*) FROM document_links;");
        bool cache_populated = (!cnt_rows.empty() && cnt_rows[0][0].as<int64_t>() > 0);

        pqxx::result rows;
        if (cache_populated) {
            // Fast indexed lookup: query only documents referencing old path or stem
            rows = tx.exec_params(
                R"(
                SELECT DISTINCT d.id::text, d.fs_path
                FROM document_links l
                JOIN documents d ON d.id = l.source_doc_id
                WHERE (l.target_norm = $1 OR l.target_norm = $2 OR l.target_norm = $3 OR l.target_stem = $4)
                  AND d.fs_path NOT LIKE '.trash/%';
                )",
                lower_norm_old,
                lower_path_no_ext,
                lower_filename,
                lower_stem
            );
        } else {
            // Fallback before initial indexing finishes
            rows = tx.exec(
                "SELECT id::text, fs_path FROM documents WHERE fs_path NOT LIKE '.trash/%';"
            );
        }

        for (const auto& r : rows) {
            std::string doc_id = r[0].as<std::string>();
            std::string fs_path = r[1].as<std::string>();

            auto access = check_access(user, doc_id, fs_path);
            if (!access.has_value() || access.value() < db::AccessLevel::Edit) {
                continue;
            }

            bool is_bundle = storage_->is_bundle(fs_path).value_or(false);
            std::string content_file = is_bundle ? (fs_path + "/index.md") : fs_path;

            auto content_res = storage_->read_file(content_file);
            if (!content_res.has_value()) {
                continue;
            }

            const std::string& orig_content = content_res.value();
            if (orig_content.find("[[") == std::string::npos && orig_content.find("](") == std::string::npos) {
                continue;
            }

            std::string updated_content = update_markdown_wikilinks(
                orig_content, fs_path, old_fs_path, new_fs_path
            );

            if (updated_content != orig_content) {
                auto write_res = storage_->write_file(content_file, updated_content, true);
                if (write_res.has_value()) {
                    updated_doc_ids.push_back(doc_id);
                    reconcile_document_links(tx, doc_id, updated_content);
                    reconcile_document_search_index(tx, doc_id, updated_content);
                }
            }
        }

        tx.commit();
    } catch (const std::exception& e) {
        std::cerr << "[WARN] update_referencing_wikilinks error: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }

    return updated_doc_ids;
}

Result<std::vector<std::string>> DocumentService::update_referencing_wikilinks_for_dir(
    const std::string& old_dir,
    const std::string& new_dir,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    std::vector<std::string> updated_doc_ids;

    try {
        pqxx::work tx(conn_res->get());

        std::string norm_old = old_dir;
        while (!norm_old.empty() && (norm_old.front() == '/' || norm_old.front() == '\\')) norm_old.erase(0, 1);
        while (!norm_old.empty() && (norm_old.back() == '/' || norm_old.back() == '\\')) norm_old.pop_back();

        std::string norm_new = new_dir;
        while (!norm_new.empty() && (norm_new.front() == '/' || norm_new.front() == '\\')) norm_new.erase(0, 1);
        while (!norm_new.empty() && (norm_new.back() == '/' || norm_new.back() == '\\')) norm_new.pop_back();

        if (norm_old.empty() || norm_new.empty() || norm_old == norm_new) {
            return updated_doc_ids;
        }

        std::string lower_old_dir = norm_old;
        std::transform(lower_old_dir.begin(), lower_old_dir.end(), lower_old_dir.begin(),
                       [](unsigned char c){ return std::tolower(c); });

        // Check if document_links table is populated
        auto cnt_rows = tx.exec("SELECT COUNT(*) FROM document_links;");
        bool cache_populated = (!cnt_rows.empty() && cnt_rows[0][0].as<int64_t>() > 0);

        pqxx::result rows;
        if (cache_populated) {
            // Fast indexed lookup: query only documents referencing files in old_dir
            rows = tx.exec_params(
                R"(
                SELECT DISTINCT d.id::text, d.fs_path
                FROM document_links l
                JOIN documents d ON d.id = l.source_doc_id
                WHERE (l.target_norm = $1 OR starts_with(l.target_norm, $1 || '/'))
                  AND d.fs_path NOT LIKE '.trash/%';
                )",
                lower_old_dir
            );
        } else {
            // Fallback before initial indexing finishes
            rows = tx.exec(
                "SELECT id::text, fs_path FROM documents WHERE fs_path NOT LIKE '.trash/%';"
            );
        }

        for (const auto& r : rows) {
            std::string doc_id = r[0].as<std::string>();
            std::string fs_path = r[1].as<std::string>();

            auto access = check_access(user, doc_id, fs_path);
            if (!access.has_value() || access.value() < db::AccessLevel::Edit) {
                continue;
            }

            bool is_bundle = storage_->is_bundle(fs_path).value_or(false);
            std::string content_file = is_bundle ? (fs_path + "/index.md") : fs_path;

            auto content_res = storage_->read_file(content_file);
            if (!content_res.has_value()) {
                continue;
            }

            const std::string& orig_content = content_res.value();
            if (orig_content.find("[[") == std::string::npos && orig_content.find("](") == std::string::npos) {
                continue;
            }

            std::string updated_content = update_markdown_wikilinks_for_directory(
                orig_content, old_dir, new_dir
            );

            if (updated_content != orig_content) {
                auto write_res = storage_->write_file(content_file, updated_content, true);
                if (write_res.has_value()) {
                    updated_doc_ids.push_back(doc_id);
                    reconcile_document_links(tx, doc_id, updated_content);
                    reconcile_document_search_index(tx, doc_id, updated_content);
                }
            }
        }

        tx.commit();
    } catch (const std::exception& e) {
        std::cerr << "[WARN] update_referencing_wikilinks_for_dir error: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }

    return updated_doc_ids;
}

Result<DocumentRecord> DocumentService::convert_document(
    const std::string& doc_id,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT fs_path, title, owner_user_id::text, number_headers FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        std::string old_fs_path = rows[0][0].as<std::string>();
        std::string title = rows[0][1].as<std::string>();
        std::string owner_id = rows[0][2].as<std::string>();
        bool num_h = rows[0][3].as<bool>();

        // Check permission (Edit access required)
        auto access_res = check_access(user, doc_id, old_fs_path);
        if (!access_res.has_value() || access_res.value() < db::AccessLevel::Edit) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        bool currently_bundle = storage_->is_bundle(old_fs_path).value_or(false) || old_fs_path.ends_with(".bundle");
        std::string new_fs_path;

        if (!currently_bundle) {
            // Convert Document -> Bundle
            // e.g., "Notes/MyDoc.md" -> "Notes/MyDoc.bundle"
            std::string base = old_fs_path;
            if (base.ends_with(".md")) {
                base = base.substr(0, base.size() - 3);
            } else if (base.ends_with(".markdown")) {
                base = base.substr(0, base.size() - 9);
            }
            new_fs_path = base + ".bundle";

            if (storage_->exists(new_fs_path).value_or(false)) {
                return std::unexpected(ErrorCode::AlreadyExists);
            }
            if (!storage_->exists(old_fs_path).value_or(false)) {
                return std::unexpected(ErrorCode::NotFound);
            }

            auto dir_res = storage_->create_directory(new_fs_path);
            if (!dir_res.has_value()) {
                return std::unexpected(dir_res.error());
            }

            std::string target_index = new_fs_path + "/index.md";
            auto move_res = storage_->move_node(old_fs_path, target_index);
            if (!move_res.has_value()) {
                return std::unexpected(move_res.error());
            }
        } else {
            // Convert Bundle -> Document
            // e.g., "Notes/MyDoc.bundle" -> "Notes/MyDoc.md"
            std::string base = old_fs_path;
            if (base.ends_with(".bundle")) {
                base = base.substr(0, base.size() - 7);
            }
            new_fs_path = base + ".md";

            if (storage_->exists(new_fs_path).value_or(false)) {
                return std::unexpected(ErrorCode::AlreadyExists);
            }

            std::string old_index = old_fs_path + "/index.md";
            if (!storage_->exists(old_index).value_or(false)) {
                return std::unexpected(ErrorCode::NotFound);
            }

            // Move any sibling assets inside the bundle to parent directory
            std::filesystem::path bundle_p(old_fs_path);
            std::string parent_dir = bundle_p.parent_path().string();

            auto child_res = storage_->list_directory(old_fs_path, true);
            if (child_res.has_value()) {
                for (const auto& child : child_res.value()) {
                    if (child.is_directory) continue;
                    if (child.relative_path == old_index) continue;

                    // Calculate destination path relative to parent_dir
                    std::filesystem::path child_p(child.relative_path);
                    std::string sub = std::filesystem::relative(child_p, bundle_p).string();
                    std::string dest_asset = (parent_dir.empty() ? "" : parent_dir + "/") + sub;

                    if (!storage_->exists(dest_asset).value_or(false)) {
                        storage_->move_node(child.relative_path, dest_asset);
                    }
                }
            }

            // Move index.md to new_fs_path
            auto move_res = storage_->move_node(old_index, new_fs_path);
            if (!move_res.has_value()) {
                return std::unexpected(move_res.error());
            }

            // Clean up remaining empty bundle directory
            auto trash_res = storage_->delete_to_trash(old_fs_path);
            if (trash_res.has_value()) {
                storage_->purge_from_trash(trash_res.value());
            }
        }

        // Update database record
        auto up_rows = tx.exec_params(
            "UPDATE documents SET fs_path = $2, updated_at = NOW() WHERE id = $1::uuid "
            "RETURNING TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "          TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
            doc_id,
            new_fs_path
        );
        std::string created_at = up_rows[0][0].as<std::string>();
        std::string updated_at = up_rows[0][1].as<std::string>();

        tx.exec_params(
            "UPDATE document_search_index "
            "SET tsv = setweight(to_tsvector('english', $2), 'A') || setweight(to_tsvector('english', left(content, 500000)), 'B') "
            "WHERE document_id = $1::uuid;",
            doc_id, title
        );

        tx.commit();

        bool is_bundle_res = storage_->is_bundle(new_fs_path).value_or(false);

        return DocumentRecord{
            .id = doc_id,
            .path = new_fs_path,
            .title = title,
            .content = "",
            .is_bundle = is_bundle_res,
            .owner_user_id = owner_id,
            .number_headers = num_h,
            .created_at = created_at,
            .updated_at = updated_at
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] convert_document failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::string> DocumentService::delete_document(
    const std::string& doc_id,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());

        auto rows = tx.exec_params(
            "SELECT id, fs_path FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        std::string fs_path = rows[0][1].as<std::string>();

        // Check permission
        auto access_res = check_access(user, doc_id, fs_path);
        if (!access_res.has_value() || access_res.value() < db::AccessLevel::Edit) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        // Check if document is currently checked out
        auto chk_rows = tx.exec_params(
            "SELECT user_id::text FROM document_checkouts WHERE fs_path = $1 OR document_id = $2::uuid;",
            fs_path, doc_id
        );
        if (!chk_rows.empty()) {
            std::string lock_user = chk_rows[0][0].as<std::string>();
            if (lock_user != user.user_id && !user.is_system_admin) {
                return std::unexpected(ErrorCode::Conflict);
            }
            tx.exec_params("DELETE FROM document_checkouts WHERE fs_path = $1 OR document_id = $2::uuid;", fs_path, doc_id);
        }

        // Soft-delete to trash in storage
        auto trash_res = storage_->delete_to_trash(fs_path);
        if (!trash_res.has_value()) {
            return std::unexpected(trash_res.error());
        }

        // Clean up persisted CRDT state
        storage_->delete_crdt_state(doc_id);

        // Delete database record (cascades to permissions, comments, tasks)
        tx.exec_params("DELETE FROM documents WHERE id = $1::uuid;", doc_id);
        tx.commit();

        return trash_res.value();
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] delete_document failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::string> DocumentService::upload_asset(
    const std::string& doc_id,
    const std::string& filename,
    std::string_view data,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string clean_fn = normalize_rel_path(filename);
    if (clean_fn.empty() || has_path_traversal(clean_fn)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT fs_path FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        std::string fs_path = rows[0][0].as<std::string>();

        // Check permission
        auto access_res = check_access(user, doc_id, fs_path);
        if (!access_res.has_value() || access_res.value() < db::AccessLevel::Edit) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        bool is_bundle = fs_path.ends_with(".bundle") && storage_->is_bundle(fs_path).value_or(false);
        std::string asset_path;
        if (is_bundle) {
            asset_path = fs_path + "/images/" + clean_fn;
        } else {
            std::filesystem::path fp(fs_path);
            std::string parent = fp.parent_path().string();
            asset_path = (parent.empty() ? "" : parent + "/") + "images/" + clean_fn;
        }

        auto write_res = storage_->write_file(asset_path, data, true);
        if (!write_res.has_value()) {
            return std::unexpected(write_res.error());
        }

        return asset_path;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] upload_asset failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::string> DocumentService::read_asset(
    const std::string& doc_id,
    const std::string& filename,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string clean_fn = normalize_rel_path(filename);
    if (clean_fn.empty() || has_path_traversal(clean_fn)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT fs_path FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        std::string fs_path = rows[0][0].as<std::string>();

        // Check permission
        auto access_res = check_access(user, doc_id, fs_path);
        if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        bool is_bundle = storage_->is_bundle(fs_path).value_or(false);
        std::string asset_path;
        if (is_bundle) {
            asset_path = fs_path + "/images/" + clean_fn;
        } else {
            std::filesystem::path fp(fs_path);
            std::string parent = fp.parent_path().string();
            asset_path = (parent.empty() ? "" : parent + "/") + "images/" + clean_fn;
        }

        return storage_->read_file(asset_path);
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] read_asset failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<DocumentRecord> DocumentService::upload_workspace_file(
    const std::string& relative_path,
    std::string_view data,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string clean_path = normalize_rel_path(relative_path);
    if (clean_path.empty() || has_path_traversal(clean_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    // Check permission on path or parent directory
    std::filesystem::path fp(clean_path);
    std::string parent_dir = fp.parent_path().string();
    if (parent_dir == ".") parent_dir = "";
    auto access_res = check_access(user, "", parent_dir);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Edit) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    // Check if file is currently checked out by another user
    auto chk_res = get_document_checkout(clean_path);
    if (chk_res.has_value() && chk_res.value().has_value()) {
        const auto& co = chk_res.value().value();
        if (co.user_id != user.user_id && !user.is_system_admin) {
            return std::unexpected(ErrorCode::Conflict);
        }
    }

    auto write_res = storage_->write_file(clean_path, data, true);
    if (!write_res.has_value()) {
        return std::unexpected(write_res.error());
    }

    std::string lower_path = to_lower_string(clean_path);
    bool is_md = lower_path.ends_with(".md") || lower_path.ends_with(".markdown");
    std::string title = is_md ? derive_title(data, clean_path) : fp.filename().string();

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());
        auto rows = tx.exec_params(
            "INSERT INTO documents (fs_path, title, owner_user_id) "
            "VALUES ($1, $2, NULLIF($3, '')::uuid) "
            "ON CONFLICT (fs_path) DO UPDATE "
            "SET title = EXCLUDED.title, updated_at = NOW() "
            "RETURNING id, COALESCE(owner_user_id::text, ''), "
            "          TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "          TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
            clean_path,
            title,
            user.user_id
        );

        if (is_md && !rows.empty()) {
            reconcile_document_search_index(tx, rows[0][0].as<std::string>(), data);
        }

        tx.commit();

        if (rows.empty()) {
            return std::unexpected(ErrorCode::DatabaseError);
        }

        return DocumentRecord{
            .id = rows[0][0].as<std::string>(),
            .path = clean_path,
            .title = title,
            .content = is_md ? std::string(data) : "",
            .is_bundle = false,
            .owner_user_id = rows[0][1].as<std::string>(),
            .number_headers = false,
            .created_at = rows[0][2].as<std::string>(),
            .updated_at = rows[0][3].as<std::string>()
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] upload_workspace_file DB upsert failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::string> DocumentService::read_workspace_file(
    const std::string& relative_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string clean_path = normalize_rel_path(relative_path);
    if (clean_path.empty() || has_path_traversal(clean_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    std::string doc_id;
    auto conn_res = db_pool_->acquire();
    if (conn_res.has_value()) {
        try {
            pqxx::read_transaction tx(conn_res->get());
            auto rows = tx.exec_params(
                "SELECT id FROM documents WHERE fs_path = $1;",
                clean_path
            );
            if (!rows.empty()) {
                doc_id = rows[0][0].as<std::string>();
            }
        } catch (...) {}
    }

    auto direct_res = storage_->read_file(clean_path);
    if (direct_res.has_value()) {
        auto access_res = check_access(user, doc_id, clean_path);
        if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }
        return direct_res;
    }

    // Basename fallback: if file was not found directly at clean_path, search workspace for matching basename
    std::filesystem::path p(clean_path);
    std::string filename = p.filename().string();
    if (!filename.empty()) {
        auto list_res = storage_->list_directory("", true);
        if (list_res.has_value()) {
            for (const auto& node : list_res.value()) {
                if (!node.is_directory && node.name == filename) {
                    std::string matched_doc_id;
                    if (conn_res.has_value()) {
                        try {
                            pqxx::read_transaction tx(conn_res->get());
                            auto rows = tx.exec_params(
                                "SELECT id FROM documents WHERE fs_path = $1;",
                                node.relative_path
                            );
                            if (!rows.empty()) {
                                matched_doc_id = rows[0][0].as<std::string>();
                            }
                        } catch (...) {}
                    }
                    auto matched_access = check_access(user, matched_doc_id, node.relative_path);
                    if (matched_access.has_value() && matched_access.value() >= db::AccessLevel::Read) {
                        return storage_->read_file(node.relative_path);
                    }
                }
            }
        }
    }

    auto access_res = check_access(user, doc_id, clean_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    return direct_res;
}

Result<nlohmann::json> DocumentService::get_workspace_tree(const auth::UserIdentity& user) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    struct DocMeta {
        std::string id;
        std::string title;
        std::string owner_id;
        std::string updated_at;
        std::string owner_team_id;
    };

    std::map<std::string, DocMeta> indexed_docs;

    struct ActiveCheckout {
        std::string user_id;
        std::string username;
        std::string display_name;
        std::string checked_out_at;
    };
    std::unordered_map<std::string, ActiveCheckout> active_checkouts;

    // List storage nodes recursively
    auto list_res = storage_->list_directory("", true);
    if (!list_res.has_value()) {
        return std::unexpected(list_res.error());
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    // Batched in-memory permission maps
    std::unordered_set<std::string> effective_teams;
    std::unordered_map<std::string, db::AccessLevel> dir_direct_grants;
    std::unordered_map<std::string, db::AccessLevel> dir_inheritable_grants;
    std::unordered_map<std::string, db::AccessLevel> doc_direct_grants;

    auto merge_level = [](db::AccessLevel& target, db::AccessLevel incoming) {
        if (static_cast<uint8_t>(incoming) > static_cast<uint8_t>(target)) {
            target = incoming;
        }
    };

    try {
        pqxx::read_transaction tx(conn_res->get());

        // 1. Fetch all documents in one query (pure read)
        auto doc_rows = tx.exec(
            "SELECT id::text, fs_path, title, COALESCE(owner_user_id::text, ''), "
            "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       COALESCE(owner_team_id::text, '') "
            "FROM documents;"
        );
        for (const auto& r : doc_rows) {
            std::string p = r[1].as<std::string>();
            indexed_docs[p] = DocMeta{
                .id = r[0].as<std::string>(),
                .title = r[2].as<std::string>(),
                .owner_id = r[3].as<std::string>(),
                .updated_at = r[4].as<std::string>(),
                .owner_team_id = r[5].as<std::string>()
            };
        }

        // Fetch active checkouts
        try {
            auto checkout_rows = tx.exec(
                "SELECT c.fs_path, c.user_id::text, u.username, u.display_name, "
                "       TO_CHAR(c.checked_out_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM document_checkouts c "
                "JOIN users u ON c.user_id = u.id;"
            );
            for (const auto& r : checkout_rows) {
                active_checkouts[r[0].as<std::string>()] = ActiveCheckout{
                    .user_id = r[1].as<std::string>(),
                    .username = r[2].as<std::string>(),
                    .display_name = r[3].as<std::string>(),
                    .checked_out_at = r[4].as<std::string>()
                };
            }
        } catch (...) {
            // Table may not exist yet or empty
        }

        if (!user.is_system_admin) {
            // 2. Fetch effective teams for non-admin user
            auto team_rows = tx.exec_params(
                R"(
                WITH RECURSIVE effective_teams AS (
                    SELECT team_id FROM team_members WHERE user_id = $1::uuid
                    UNION
                    SELECT tp.parent_team_id
                    FROM team_parents tp
                    JOIN effective_teams et ON tp.child_team_id = et.team_id
                )
                SELECT team_id::text FROM effective_teams;
                )",
                user.user_id
            );
            for (const auto& r : team_rows) {
                effective_teams.insert(r[0].as<std::string>());
            }

            // 3. Document ownership grants
            for (const auto& [path, doc] : indexed_docs) {
                if (!doc.owner_id.empty() && doc.owner_id == user.user_id) {
                    merge_level(doc_direct_grants[doc.id], db::AccessLevel::Edit);
                } else if (!doc.owner_team_id.empty() && effective_teams.contains(doc.owner_team_id)) {
                    merge_level(doc_direct_grants[doc.id], db::AccessLevel::Edit);
                }
            }

            // 4. Directory ownership from directory_metadata
            auto dir_meta_rows = tx.exec(
                "SELECT directory_path, COALESCE(owner_user_id::text, ''), COALESCE(owner_team_id::text, '') "
                "FROM directory_metadata;"
            );
            for (const auto& r : dir_meta_rows) {
                std::string d_path = r[0].as<std::string>();
                while (!d_path.empty() && (d_path.front() == '/' || d_path.front() == '\\')) d_path.erase(0, 1);
                while (!d_path.empty() && (d_path.back() == '/' || d_path.back() == '\\')) d_path.pop_back();

                std::string owner_u = r[1].as<std::string>();
                std::string owner_t = r[2].as<std::string>();
                if (!owner_u.empty() && owner_u == user.user_id) {
                    merge_level(dir_direct_grants[d_path], db::AccessLevel::Edit);
                    merge_level(dir_inheritable_grants[d_path], db::AccessLevel::Edit);
                } else if (!owner_t.empty() && effective_teams.contains(owner_t)) {
                    merge_level(dir_direct_grants[d_path], db::AccessLevel::Edit);
                    merge_level(dir_inheritable_grants[d_path], db::AccessLevel::Edit);
                }
            }

            // 5. Explicit ACL permissions
            auto perm_rows = tx.exec(
                "SELECT target_type, COALESCE(target_id::text, ''), COALESCE(directory_path, ''), "
                "       grantee_type, COALESCE(grantee_id::text, ''), access_level, is_inheritable "
                "FROM permissions;"
            );
            for (const auto& r : perm_rows) {
                std::string target_type = r[0].as<std::string>();
                std::string target_id = r[1].as<std::string>();
                std::string dir_path = r[2].as<std::string>();
                while (!dir_path.empty() && (dir_path.front() == '/' || dir_path.front() == '\\')) dir_path.erase(0, 1);
                while (!dir_path.empty() && (dir_path.back() == '/' || dir_path.back() == '\\')) dir_path.pop_back();

                std::string grantee_type = r[3].as<std::string>();
                std::string grantee_id = r[4].as<std::string>();
                db::AccessLevel lvl = db::parse_access_level(r[5].as<std::string>());
                bool is_inheritable = r[6].as<bool>();

                bool applies = false;
                if (grantee_type == "USER" && grantee_id == user.user_id) {
                    applies = true;
                } else if (grantee_type == "TEAM" && effective_teams.contains(grantee_id)) {
                    applies = true;
                } else if (grantee_type == "EVERYONE") {
                    applies = true;
                }

                if (!applies) continue;

                if (target_type == "DOCUMENT" && !target_id.empty()) {
                    merge_level(doc_direct_grants[target_id], lvl);
                } else if (target_type == "DIRECTORY") {
                    merge_level(dir_direct_grants[dir_path], lvl);
                    if (is_inheritable) {
                        merge_level(dir_inheritable_grants[dir_path], lvl);
                    }
                }
            }
        }
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] get_workspace_tree DB fetch failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto resolve_node_permission = [&](const std::string& doc_id, const std::string& rel_path, bool is_dir) -> db::AccessLevel {
        if (user.is_system_admin) {
            return db::AccessLevel::Admin;
        }

        db::AccessLevel effective = db::AccessLevel::None;

        if (!doc_id.empty()) {
            auto it = doc_direct_grants.find(doc_id);
            if (it != doc_direct_grants.end()) {
                merge_level(effective, it->second);
            }
        }

        // Walk directory hierarchy from current down to root
        std::filesystem::path current;
        bool is_direct = false;
        if (is_dir) {
            current = std::filesystem::path(rel_path);
            is_direct = true;
        } else {
            current = std::filesystem::path(rel_path).parent_path();
            is_direct = false;
        }

        while (true) {
            std::string d_str = current.string();
            if (d_str == "." || d_str == "/") d_str = "";
            while (!d_str.empty() && (d_str.front() == '/' || d_str.front() == '\\')) d_str.erase(0, 1);
            while (!d_str.empty() && (d_str.back() == '/' || d_str.back() == '\\')) d_str.pop_back();

            if (is_direct) {
                auto direct_it = dir_direct_grants.find(d_str);
                if (direct_it != dir_direct_grants.end()) {
                    merge_level(effective, direct_it->second);
                }
            } else {
                auto inheritable_it = dir_inheritable_grants.find(d_str);
                if (inheritable_it != dir_inheritable_grants.end()) {
                    merge_level(effective, inheritable_it->second);
                }
            }

            is_direct = false;
            if (d_str.empty() || current == "/" || current == ".") {
                break;
            }
            current = current.parent_path();
        }

        return effective;
    };

    nlohmann::json items = nlohmann::json::array();
    for (const auto& node : list_res.value()) {
        // Skip internal files/folders inside .bundle directories in tree listing
        if (node.relative_path.find(".bundle/") != std::string::npos) {
            continue;
        }

        std::string doc_id = indexed_docs.contains(node.relative_path) ? indexed_docs[node.relative_path].id : "";
        bool is_bundle_node = node.is_bundle && node.relative_path.ends_with(".bundle");

        auto access = resolve_node_permission(doc_id, node.relative_path, node.is_directory && !is_bundle_node);
        if (access < db::AccessLevel::Read) {
            continue; // Exclude node user is not permitted to see
        }

        nlohmann::json item;
        item["name"] = node.name;
        item["path"] = node.relative_path;
        item["is_directory"] = node.is_directory;
        item["is_bundle"] = is_bundle_node;
        item["size_bytes"] = node.size_bytes;

        if (indexed_docs.contains(node.relative_path) && (!node.is_directory || is_bundle_node)) {
            const auto& meta = indexed_docs[node.relative_path];
            item["id"] = meta.id;
            item["title"] = meta.title;
            item["owner_user_id"] = meta.owner_id;
            item["updated_at"] = meta.updated_at;
        } else if (!node.is_directory || is_bundle_node) {
            std::string lower_path = to_lower_string(node.relative_path);
            bool is_md = is_bundle_node || lower_path.ends_with(".md") || lower_path.ends_with(".markdown");
            item["title"] = is_md ? derive_title("", node.relative_path) : node.name;
        }

        if (active_checkouts.contains(node.relative_path)) {
            const auto& co = active_checkouts[node.relative_path];
            item["checkout"] = nlohmann::json{
                {"is_checked_out", true},
                {"user_id", co.user_id},
                {"username", co.username},
                {"display_name", co.display_name},
                {"checked_out_at", co.checked_out_at},
                {"is_checked_out_by_me", (co.user_id == user.user_id)}
            };
        } else {
            item["checkout"] = nlohmann::json{
                {"is_checked_out", false}
            };
        }

        items.push_back(std::move(item));
    }

    return items;
}

Result<renderer::ReviewBundle> DocumentService::get_document_reviews(
    const std::string& doc_id,
    const auth::UserIdentity& user
) {
    if (!db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::read_transaction tx(conn_res->get());

        // Check if doc exists and retrieve fs_path
        auto rows = tx.exec_params(
            "SELECT fs_path FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }
        std::string fs_path = rows[0][0].as<std::string>();

        auto access_res = check_access(user, doc_id, fs_path);
        if (!access_res.has_value()) {
            return std::unexpected(access_res.error());
        }
        if (access_res.value() < db::AccessLevel::Read) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        renderer::ReviewBundle bundle;

        // Fetch comments
        auto comment_rows = tx.exec_params(
            "SELECT c.id::text, c.content, c.status, "
            "       TO_CHAR(c.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       u.username, u.display_name "
            "FROM comments c "
            "JOIN users u ON c.author_id = u.id "
            "WHERE c.document_id = $1::uuid AND c.status NOT IN ('ARCHIVED', 'DELETED') "
            "ORDER BY c.created_at ASC;",
            doc_id
        );
        for (const auto& r : comment_rows) {
            bundle.comments.push_back({
                .id = r[0].as<std::string>(),
                .author_username = r[4].as<std::string>(),
                .author_display_name = r[5].as<std::string>(),
                .content = r[1].as<std::string>(),
                .status = r[2].as<std::string>(),
                .created_at = r[3].as<std::string>()
            });
        }

        // Fetch suggestions
        auto suggestion_rows = tx.exec_params(
            "SELECT s.id::text, s.original_text, s.suggested_text, s.status, "
            "       TO_CHAR(s.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       u.username, u.display_name "
            "FROM suggestions s "
            "JOIN users u ON s.author_id = u.id "
            "WHERE s.document_id = $1::uuid "
            "ORDER BY s.created_at ASC;",
            doc_id
        );
        for (const auto& r : suggestion_rows) {
            bundle.suggestions.push_back({
                .id = r[0].as<std::string>(),
                .author_username = r[5].as<std::string>(),
                .author_display_name = r[6].as<std::string>(),
                .original_text = r[1].as<std::string>(),
                .suggested_text = r[2].as<std::string>(),
                .status = r[3].as<std::string>(),
                .created_at = r[4].as<std::string>()
            });
        }

        // Fetch tasks
        auto task_rows = tx.exec_params(
            "SELECT t.id::text, t.description, t.is_completed, "
            "       TO_CHAR(t.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       COALESCE(u.username, ''), COALESCE(u.display_name, '') "
            "FROM tasks t "
            "LEFT JOIN users u ON t.assignee_id = u.id "
            "WHERE t.document_id = $1::uuid "
            "ORDER BY t.created_at ASC;",
            doc_id
        );
        for (const auto& r : task_rows) {
            bundle.tasks.push_back({
                .id = r[0].as<std::string>(),
                .description = r[1].as<std::string>(),
                .is_completed = r[2].as<bool>(),
                .assignee_username = r[4].as<std::string>(),
                .assignee_display_name = r[5].as<std::string>(),
                .created_at = r[3].as<std::string>()
            });
        }

        return bundle;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] get_document_reviews failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<nlohmann::json> DocumentService::get_recent_documents(
    const auth::UserIdentity& user,
    size_t limit
) {
    if (!db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT id, fs_path, title, COALESCE(owner_user_id::text, ''), "
            "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
            "FROM documents "
            "ORDER BY updated_at DESC "
            "LIMIT $1;",
            std::max(static_cast<size_t>(1), std::min(limit * 2, static_cast<size_t>(100)))
        );

        nlohmann::json results = nlohmann::json::array();
        for (const auto& r : rows) {
            std::string doc_id = r[0].as<std::string>();
            std::string fs_path = r[1].as<std::string>();
            auto access = check_access(user, doc_id, fs_path);
            if (access.has_value() && access.value() >= db::AccessLevel::Read) {
                bool is_bundle = fs_path.ends_with(".bundle") && (storage_ ? storage_->is_bundle(fs_path).value_or(false) : false);
                results.push_back({
                    {"id", doc_id},
                    {"path", fs_path},
                    {"title", r[2].as<std::string>()},
                    {"owner_user_id", r[3].as<std::string>()},
                    {"created_at", r[4].as<std::string>()},
                    {"updated_at", r[5].as<std::string>()},
                    {"is_bundle", is_bundle}
                });
                if (results.size() >= limit) {
                    break;
                }
            }
        }
        return results;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] get_recent_documents failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

std::string DocumentService::build_path_ilike_pattern(std::string_view query) {
    auto parsed = parse_path_query(query);
    if (parsed.segments.empty()) {
        if (parsed.has_slash) {
            return "%/%";
        }
        return "%" + escape_ilike_pattern(query) + "%";
    }

    std::string pattern = "%";
    for (size_t i = 0; i < parsed.segments.size(); ++i) {
        if (i > 0) {
            pattern += "/%";
        }
        pattern += escape_ilike_pattern(parsed.segments[i]);
        pattern += "%";
    }
    if (parsed.trailing_slash) {
        pattern += "/%";
    }
    return pattern;
}

bool DocumentService::matches_path_query(std::string_view fs_path, std::string_view query) {
    if (query.empty()) {
        return false;
    }
    auto to_lower = [](std::string_view s) {
        std::string out;
        out.reserve(s.size());
        for (char c : s) {
            out.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));
        }
        return out;
    };

    std::string lpath = to_lower(fs_path);
    std::string lquery = to_lower(query);
    auto parsed = parse_path_query(lquery);

    if (parsed.segments.empty()) {
        if (parsed.has_slash) {
            return lpath.find('/') != std::string::npos;
        }
        return false;
    }

    size_t pos = 0;
    for (size_t i = 0; i < parsed.segments.size(); ++i) {
        if (i > 0) {
            size_t slash_pos = lpath.find('/', pos);
            if (slash_pos == std::string::npos) {
                return false;
            }
            pos = slash_pos + 1;
        }
        size_t found = lpath.find(parsed.segments[i], pos);
        if (found == std::string::npos) {
            return false;
        }
        pos = found + parsed.segments[i].size();
    }

    if (parsed.trailing_slash && lpath.find('/', pos) == std::string::npos) {
        return false;
    }

    return true;
}

Result<nlohmann::json> DocumentService::search_documents(
    const std::string& query,
    const std::string& path_prefix,
    size_t limit,
    const auth::UserIdentity& user,
    bool title_only,
    std::chrono::milliseconds timeout,
    bool* timed_out,
    std::function<bool()> is_cancelled
) {
    if (!db_pool_ || !storage_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    if (timed_out) {
        *timed_out = false;
    }

    if (query.empty()) {
        return nlohmann::json::array();
    }

    if (limit == 0) {
        limit = 20;
    }

    auto deadline = std::chrono::steady_clock::now() + timeout;

    struct CandidateDoc {
        std::string id;
        std::string fs_path;
        std::string title;
        std::string updated_at;
        std::string content;
        bool is_indexed = false;
    };
    std::vector<CandidateDoc> candidates;

    std::string escaped_query = escape_ilike_pattern(query);
    std::string path_ilike_pattern = build_path_ilike_pattern(query);

    {
        auto conn_res = db_pool_->acquire();
        if (!conn_res.has_value()) {
            return std::unexpected(conn_res.error());
        }

        try {
            pqxx::read_transaction tx(conn_res->get());

            // Batch-load permissions once per search
            auto eval_res = db::FastPermissionEvaluator::create(tx, user.user_id, user.is_system_admin);
            if (!eval_res.has_value()) {
                return std::unexpected(eval_res.error());
            }
            const auto& evaluator = *eval_res;

            pqxx::result rows;
            if (title_only) {
                rows = tx.exec_params(
                    "SELECT d.id::text, d.fs_path, d.title, "
                    "       TO_CHAR(d.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                    "       COALESCE(d.owner_user_id::text, ''), "
                    "       COALESCE(d.owner_team_id::text, ''), "
                    "       '' AS content, "
                    "       FALSE AS is_indexed "
                    "FROM documents d "
                    "WHERE ($1 = '' OR starts_with(d.fs_path, $1)) "
                    "  AND d.fs_path NOT LIKE '.trash/%' "
                    "  AND ( "
                    "      d.title ILIKE '%' || $2 || '%' ESCAPE '\\' "
                    "      OR d.fs_path ILIKE $3 ESCAPE '\\' "
                    "  ) "
                    "ORDER BY "
                    "  CASE "
                    "    WHEN d.title ILIKE '%' || $2 || '%' ESCAPE '\\' THEN 0 "
                    "    WHEN d.fs_path ILIKE '%' || $2 || '%' ESCAPE '\\' THEN 1 "
                    "    ELSE 2 "
                    "  END, "
                    "  d.updated_at DESC;",
                    path_prefix,
                    escaped_query,
                    path_ilike_pattern
                );
            } else {
                rows = tx.exec_params(
                    "SELECT d.id::text, d.fs_path, d.title, "
                    "       TO_CHAR(d.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                    "       COALESCE(d.owner_user_id::text, ''), "
                    "       COALESCE(d.owner_team_id::text, ''), "
                    "       COALESCE(s.content, '') AS content, "
                    "       (s.document_id IS NOT NULL) AS is_indexed "
                    "FROM documents d "
                    "LEFT JOIN document_search_index s ON s.document_id = d.id "
                    "WHERE ($1 = '' OR starts_with(d.fs_path, $1)) "
                    "  AND d.fs_path NOT LIKE '.trash/%' "
                    "  AND ( "
                    "      d.title ILIKE '%' || $2 || '%' ESCAPE '\\' "
                    "      OR d.fs_path ILIKE $3 ESCAPE '\\' "
                    "      OR (s.tsv @@ plainto_tsquery('english', $4)) "
                    "      OR (s.content ILIKE '%' || $2 || '%' ESCAPE '\\') "
                    "      OR (s.document_id IS NULL) "
                    "  ) "
                    "ORDER BY "
                    "  CASE "
                    "    WHEN d.title ILIKE '%' || $2 || '%' ESCAPE '\\' THEN 0 "
                    "    WHEN d.fs_path ILIKE '%' || $2 || '%' ESCAPE '\\' THEN 1 "
                    "    WHEN d.fs_path ILIKE $3 ESCAPE '\\' THEN 2 "
                    "    ELSE 3 "
                    "  END, "
                    "  d.updated_at DESC;",
                    path_prefix,
                    escaped_query,
                    path_ilike_pattern,
                    query
                );
            }

            for (const auto& r : rows) {
                std::string doc_id = r[0].as<std::string>();
                std::string fs_path = r[1].as<std::string>();
                std::string title = r[2].as<std::string>();
                std::string updated_at = r[3].as<std::string>();
                std::string owner_u = r[4].as<std::string>();
                std::string owner_t = r[5].as<std::string>();
                std::string content = r[6].as<std::string>();
                bool is_indexed = r[7].as<bool>();

                // When performing text search (not title_only), skip binary documents
                if (!title_only && is_binary_path(fs_path)) {
                    continue;
                }

                auto access = evaluator.evaluate_document(doc_id, fs_path, owner_u, owner_t);
                if (access < db::AccessLevel::Read) {
                    continue;
                }

                candidates.push_back(CandidateDoc{
                    .id = std::move(doc_id),
                    .fs_path = std::move(fs_path),
                    .title = std::move(title),
                    .updated_at = std::move(updated_at),
                    .content = std::move(content),
                    .is_indexed = is_indexed
                });
            }
        } catch (const std::exception& e) {
            std::cerr << "[ERROR] search_documents failed: " << e.what() << "\n";
            return std::unexpected(ErrorCode::DatabaseError);
        }
    }

    auto to_lower = [](std::string s) {
        for (auto& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        return s;
    };
    std::string lq = to_lower(query);

    nlohmann::json results = nlohmann::json::array();
    for (const auto& doc : candidates) {
        if (is_cancelled && is_cancelled()) {
            break;
        }

        if (std::chrono::steady_clock::now() >= deadline) {
            if (timed_out) {
                *timed_out = true;
            }
            break;
        }

        // When performing text search (not title_only), skip binary documents
        if (!title_only && is_binary_path(doc.fs_path)) {
            continue;
        }

        std::string ltitle = to_lower(doc.title);
        std::string snippet;
        std::string match_type;

        if (ltitle.find(lq) != std::string::npos) {
            match_type = "title";
            snippet = "Matched title: " + doc.title;
        } else if (matches_path_query(doc.fs_path, query)) {
            match_type = "path";
            snippet = "Matched path: " + doc.fs_path;
        } else if (!title_only) {
            std::string content = doc.content;
            if (!doc.is_indexed || content.empty()) {
                if (is_binary_path(doc.fs_path)) {
                    continue;
                }
                bool is_bundle = storage_->is_bundle(doc.fs_path).value_or(false);
                std::string read_path = is_bundle ? (doc.fs_path + "/index.md") : doc.fs_path;
                auto raw_res = storage_->read_file(read_path);
                if (raw_res.has_value()) {
                    content = std::move(raw_res.value());
                }
            }

            // Skip files that contain null bytes or invalid UTF-8
            if (content.find('\0') != std::string::npos || !is_valid_utf8(content)) {
                continue;
            }

            std::string lcontent = to_lower(content);
            auto pos = lcontent.find(lq);

            // If exact substring not found, check if stemmed query words match (for FTS matches)
            if (pos == std::string::npos && doc.is_indexed) {
                std::istringstream iss(query);
                std::string word;
                while (iss >> word) {
                    if (word.size() >= 3) {
                        pos = lcontent.find(to_lower(word));
                        if (pos != std::string::npos) break;
                    }
                }
                if (pos == std::string::npos && !content.empty()) {
                    pos = 0;
                }
            }

            if (pos != std::string::npos) {
                match_type = "content";
                size_t start = pos > 35 ? pos - 35 : 0;
                while (start > 0 && (static_cast<unsigned char>(content[start]) & 0xC0) == 0x80) {
                    start--;
                }
                while (start < pos && (static_cast<unsigned char>(content[start]) & 0xC0) == 0x80) {
                    start++;
                }

                size_t end = std::min(content.size(), pos + lq.size() + 35);
                while (end < content.size() && (static_cast<unsigned char>(content[end]) & 0xC0) == 0x80) {
                    end++;
                }

                size_t back = end;
                while (back > start && back > (end > 4 ? end - 4 : start) && (static_cast<unsigned char>(content[back - 1]) & 0xC0) == 0x80) {
                    back--;
                }
                if (back > start) {
                    unsigned char lead = static_cast<unsigned char>(content[back - 1]);
                    size_t needed = 0;
                    if ((lead & 0xE0) == 0xC0) needed = 1;
                    else if ((lead & 0xF0) == 0xE0) needed = 2;
                    else if ((lead & 0xF8) == 0xF0) needed = 3;
                    if (needed > 0 && (end - back) < needed) {
                        end = back - 1;
                    }
                }

                std::string sub = content.substr(start, end - start);
                for (auto& ch : sub) {
                    if (ch == '\n' || ch == '\r') ch = ' ';
                }
                snippet = (start > 0 ? "..." : "") + sub + (end < content.size() ? "..." : "");
            }
        }

        if (!match_type.empty()) {
            bool is_bundle = storage_->is_bundle(doc.fs_path).value_or(false);
            results.push_back({
                {"id", doc.id},
                {"path", doc.fs_path},
                {"title", doc.title},
                {"snippet", snippet},
                {"match_type", match_type},
                {"updated_at", doc.updated_at},
                {"is_bundle", is_bundle}
            });
            if (results.size() >= limit) {
                break;
            }
        }
    }
    return results;
}

Result<nlohmann::json> DocumentService::list_trash(const auth::UserIdentity& user) {
    (void)user;
    if (!storage_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto list_res = storage_->list_trash();
    if (!list_res.has_value()) {
        return std::unexpected(list_res.error());
    }

    nlohmann::json items = nlohmann::json::array();
    for (const auto& node : list_res.value()) {
        std::time_t t = std::chrono::system_clock::to_time_t(node.last_modified);
        std::tm tm{};
#if defined(_WIN32)
        gmtime_s(&tm, &t);
#else
        gmtime_r(&t, &tm);
#endif
        std::ostringstream ss;
        ss << std::put_time(&tm, "%Y-%m-%dT%H:%M:%SZ");

        items.push_back({
            {"id", node.name},
            {"path", node.relative_path},
            {"name", node.name},
            {"size_bytes", node.size_bytes},
            {"is_directory", node.is_directory},
            {"is_bundle", node.is_bundle},
            {"deleted_at", ss.str()}
        });
    }

    return items;
}

Result<DocumentRecord> DocumentService::restore_trash_item(
    const std::string& trash_id,
    const std::string& target_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string restore_dest = target_path;
    if (restore_dest.empty()) {
        auto trash_res = storage_->list_trash();
        if (trash_res.has_value()) {
            for (const auto& item : trash_res.value()) {
                if (item.name == trash_id) {
                    restore_dest = item.relative_path;
                    break;
                }
            }
        }
    }

    if (restore_dest.empty()) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto rest_res = storage_->restore_from_trash(trash_id, restore_dest);
    if (!rest_res.has_value()) {
        return std::unexpected(rest_res.error());
    }

    bool is_bundle = storage_->is_bundle(restore_dest).value_or(false);
    auto info_res = storage_->get_node_info(restore_dest);
    bool is_pure_dir = info_res.has_value() && info_res->is_directory && !is_bundle;

    if (is_pure_dir) {
        auto conn_res = db_pool_->acquire();
        if (conn_res.has_value()) {
            try {
                pqxx::work tx(conn_res->get());
                tx.exec_params(
                    "INSERT INTO directory_metadata (directory_path, owner_user_id) "
                    "VALUES ($1, $2::uuid) ON CONFLICT (directory_path) DO UPDATE SET updated_at = NOW();",
                    restore_dest,
                    user.user_id
                );
                auto list_res = storage_->list_directory(restore_dest, true);
                if (list_res.has_value()) {
                    for (const auto& child : list_res.value()) {
                        if (child.is_directory && !child.is_bundle) continue;
                        if (child.relative_path.find("/images/") != std::string::npos ||
                            child.relative_path.find(".bundle/") != std::string::npos) {
                            continue;
                        }
                        std::string doc_content;
                        if (child.is_bundle) {
                            auto r = storage_->read_file(child.relative_path + "/index.md");
                            if (r) doc_content = *r;
                        } else {
                            auto r = storage_->read_file(child.relative_path);
                            if (r) doc_content = *r;
                        }
                        std::string doc_title = derive_title(doc_content, child.relative_path);
                        tx.exec_params(
                            "INSERT INTO documents (fs_path, title, owner_user_id) "
                            "VALUES ($1, $2, $3::uuid) "
                            "ON CONFLICT (fs_path) DO UPDATE SET updated_at = NOW(), title = EXCLUDED.title;",
                            child.relative_path,
                            doc_title,
                            user.user_id
                        );
                    }
                }
                tx.commit();
            } catch (const std::exception& e) {
                std::cerr << "[ERROR] restore_trash_item directory re-indexing failed: " << e.what() << "\n";
            }
        }
        return DocumentRecord{
            .id = "",
            .path = restore_dest,
            .title = restore_dest,
            .content = "",
            .is_bundle = false,
            .owner_user_id = user.user_id,
            .number_headers = false,
            .created_at = "",
            .updated_at = ""
        };
    }

    std::string content;
    if (is_bundle) {
        auto b_res = storage_->read_file(restore_dest + "/index.md");
        content = b_res.value_or("");
    } else {
        auto f_res = storage_->read_file(restore_dest);
        content = f_res.value_or("");
    }

    std::string title = derive_title(content, restore_dest);

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    try {
        pqxx::work tx(conn_res->get());
        auto rows = tx.exec_params(
            "INSERT INTO documents (fs_path, title, owner_user_id) "
            "VALUES ($1, $2, $3::uuid) "
            "ON CONFLICT (fs_path) DO UPDATE SET updated_at = NOW(), title = EXCLUDED.title "
            "RETURNING id, TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
            restore_dest,
            title,
            user.user_id
        );

        std::string doc_id = rows[0][0].as<std::string>();
        std::string created_at = rows[0][1].as<std::string>();
        std::string updated_at = rows[0][2].as<std::string>();

        tx.commit();

        return DocumentRecord{
            .id = doc_id,
            .path = restore_dest,
            .title = title,
            .content = content,
            .is_bundle = is_bundle,
            .owner_user_id = user.user_id,
            .number_headers = false,
            .created_at = created_at,
            .updated_at = updated_at
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] restore_trash_item DB re-indexing failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::purge_trash_item(
    const std::string& trash_id,
    const auth::UserIdentity& user
) {
    (void)user;
    if (!storage_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    return storage_->purge_from_trash(trash_id);
}

Result<nlohmann::json> DocumentService::list_document_assets(
    const std::string& doc_id,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    std::string fs_path;
    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT fs_path FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }
        fs_path = rows[0][0].as<std::string>();
    } catch (...) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto access_res = check_access(user, doc_id, fs_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    bool is_bundle = fs_path.ends_with(".bundle") && storage_->is_bundle(fs_path).value_or(false);
    std::string scan_dir = is_bundle ? fs_path : std::filesystem::path(fs_path).parent_path().string();

    nlohmann::json assets = nlohmann::json::array();
    auto list_res = storage_->list_directory(scan_dir, true);
    if (list_res.has_value()) {
        for (const auto& node : list_res.value()) {
            if (node.is_directory) continue;

            // Skip main document file
            std::string lower_node = to_lower_string(node.relative_path);
            if (lower_node == to_lower_string(fs_path) ||
                lower_node == to_lower_string(fs_path + "/index.md")) {
                continue;
            }

            // Path relative to scan_dir
            std::string bundle_rel = node.relative_path;
            if (!scan_dir.empty() && bundle_rel.starts_with(scan_dir + "/")) {
                bundle_rel = bundle_rel.substr(scan_dir.length() + 1);
            }

            bool is_img = lower_node.ends_with(".png") || lower_node.ends_with(".jpg") ||
                          lower_node.ends_with(".jpeg") || lower_node.ends_with(".gif") ||
                          lower_node.ends_with(".svg") || lower_node.ends_with(".webp") ||
                          lower_node.ends_with(".ico") || lower_node.ends_with(".bmp");

            nlohmann::json asset;
            asset["name"] = node.name;
            asset["relative_path"] = node.relative_path;
            asset["bundle_relative_path"] = bundle_rel;
            asset["size_bytes"] = node.size_bytes;
            asset["is_image"] = is_img;

            std::time_t tt = std::chrono::system_clock::to_time_t(node.last_modified);
            std::stringstream ss;
            ss << std::put_time(std::gmtime(&tt), "%Y-%m-%dT%H:%M:%SZ");
            asset["last_modified"] = ss.str();

            asset["url"] = "/api/v1/workspaces/files?path=" + node.relative_path;
            assets.push_back(std::move(asset));
        }
    }

    nlohmann::json result;
    result["doc_id"] = doc_id;
    result["fs_path"] = fs_path;
    result["is_bundle"] = is_bundle;
    result["assets"] = std::move(assets);
    return result;
}

Result<void> DocumentService::delete_document_asset(
    const std::string& doc_id,
    const std::string& filename,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    std::string fs_path;
    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT fs_path FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }
        fs_path = rows[0][0].as<std::string>();
    } catch (...) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto access_res = check_access(user, doc_id, fs_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Edit) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    std::string clean_fn = normalize_rel_path(filename);
    if (clean_fn.empty() || has_path_traversal(clean_fn)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    bool is_bundle = storage_->is_bundle(fs_path).value_or(false);
    std::string asset_path;
    if (is_bundle) {
        if (clean_fn.find('/') != std::string::npos) {
            asset_path = fs_path + "/" + clean_fn;
        } else {
            asset_path = fs_path + "/images/" + clean_fn;
            if (!storage_->read_file(asset_path).has_value()) {
                asset_path = fs_path + "/" + clean_fn;
            }
        }
    } else {
        std::filesystem::path fp(fs_path);
        std::string parent = fp.parent_path().string();
        asset_path = (parent.empty() ? "" : parent + "/") + clean_fn;
    }

    auto rm_res = storage_->delete_to_trash(asset_path);
    if (!rm_res.has_value()) {
        return std::unexpected(rm_res.error());
    }

    return {};
}

Result<std::string> DocumentService::export_bundle_zip(
    const std::string& relative_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string clean_path = normalize_rel_path(relative_path);
    if (has_path_traversal(clean_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    std::string doc_id;
    auto conn_res = db_pool_->acquire();
    if (conn_res.has_value()) {
        try {
            pqxx::read_transaction tx(conn_res->get());
            auto rows = tx.exec_params(
                "SELECT id FROM documents WHERE fs_path = $1;",
                clean_path
            );
            if (!rows.empty()) {
                doc_id = rows[0][0].as<std::string>();
            }
        } catch (...) {}
    }

    auto access_res = check_access(user, doc_id, clean_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    auto exists_res = storage_->exists(clean_path);
    if (!exists_res.has_value() || !exists_res.value()) {
        return std::unexpected(ErrorCode::NotFound);
    }

    std::vector<ZipFileEntry> entries;
    auto info_res = storage_->get_node_info(clean_path);
    bool is_dir = info_res.has_value() && info_res->is_directory;

    if (!is_dir) {
        auto file_res = storage_->read_file(clean_path);
        if (!file_res.has_value()) {
            return std::unexpected(file_res.error());
        }
        std::filesystem::path fp(clean_path);
        entries.push_back({
            .path_in_zip = fp.filename().string(),
            .data = file_res.value()
        });
    } else {
        auto list_res = storage_->list_directory(clean_path, true);
        if (!list_res.has_value()) {
            return std::unexpected(list_res.error());
        }

        for (const auto& node : list_res.value()) {
            if (node.is_directory) continue;
            auto file_res = storage_->read_file(node.relative_path);
            if (!file_res.has_value()) continue;

            std::string sub_path = node.relative_path;
            if (!clean_path.empty() && sub_path.starts_with(clean_path + "/")) {
                sub_path = sub_path.substr(clean_path.length() + 1);
            }
            entries.push_back({
                .path_in_zip = sub_path,
                .data = file_res.value()
            });
        }
    }

    return create_zip_archive(entries);
}

Result<std::string> DocumentService::export_document_bundle_zip(
    const std::string& doc_id,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    std::string fs_path;
    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT fs_path FROM documents WHERE id = $1::uuid;",
            doc_id
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }
        fs_path = rows[0][0].as<std::string>();
    } catch (...) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    return export_bundle_zip(fs_path, user);
}

Result<std::string> DocumentService::import_asset_from_workspace(
    const std::string& doc_id,
    const std::string& source_path,
    const std::string& target_filename,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string clean_src = normalize_rel_path(source_path);
    if (clean_src.empty() || has_path_traversal(clean_src)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    // 1. Check Read access to source file
    std::string src_doc_id;
    auto conn_res = db_pool_->acquire();
    if (conn_res.has_value()) {
        try {
            pqxx::read_transaction tx(conn_res->get());
            auto rows = tx.exec_params(
                "SELECT id FROM documents WHERE fs_path = $1;",
                clean_src
            );
            if (!rows.empty()) {
                src_doc_id = rows[0][0].as<std::string>();
            }
        } catch (...) {}
    }

    auto src_access = check_access(user, src_doc_id, clean_src);
    if (!src_access.has_value() || src_access.value() < db::AccessLevel::Read) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    // 2. Read source file content
    auto data_res = storage_->read_file(clean_src);
    if (!data_res.has_value()) {
        return std::unexpected(data_res.error());
    }

    // 3. Resolve target filename
    std::string fn = target_filename;
    if (fn.empty()) {
        std::filesystem::path fp(clean_src);
        fn = fp.filename().string();
    }

    // 4. Upload into bundle via upload_asset (which enforces Edit permission on doc_id)
    return upload_asset(doc_id, fn, data_res.value(), user);
}

Result<nlohmann::json> DocumentService::get_directory_dashboard(
    const std::string& relative_path,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    std::string clean_path = normalize_rel_path(relative_path);
    if (has_path_traversal(clean_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto access_res = check_access(user, "", clean_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    auto list_res = storage_->list_directory(clean_path, false);
    if (!list_res.has_value()) {
        return std::unexpected(list_res.error());
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    struct ChildDocMeta {
        std::string id;
        std::string title;
        std::string owner_user_id;
        std::string owner_name;
        std::string updated_at;
        int comments_count{0};
        int suggestions_count{0};
        int open_tasks_count{0};
    };
    std::map<std::string, ChildDocMeta> doc_metas;
    std::map<std::string, std::pair<std::string, std::string>> dir_owners;
    struct ActiveCheckout {
        std::string user_id;
        std::string username;
        std::string display_name;
        std::string checked_out_at;
    };
    std::unordered_map<std::string, ActiveCheckout> active_checkouts;

    try {
        pqxx::read_transaction tx(conn_res->get());

        auto doc_rows = tx.exec_params(
            R"(
            SELECT d.id, d.fs_path, d.title, COALESCE(d.owner_user_id::text, ''),
                   COALESCE(u.display_name, u.username, ''),
                   TO_CHAR(d.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                   (SELECT COUNT(*) FROM comments c WHERE c.document_id = d.id AND c.status = 'OPEN'),
                   (SELECT COUNT(*) FROM suggestions s WHERE s.document_id = d.id AND s.status = 'PENDING'),
                   (SELECT COUNT(*) FROM tasks t WHERE t.document_id = d.id AND t.is_completed = FALSE)
            FROM documents d
            LEFT JOIN users u ON d.owner_user_id = u.id
            WHERE ($1 = '' AND strpos(d.fs_path, '/') = 0) OR ($1 <> '' AND starts_with(d.fs_path, $1 || '/'));
            )",
            clean_path
        );

        for (const auto& r : doc_rows) {
            std::string p = r[1].as<std::string>();
            doc_metas[p] = ChildDocMeta{
                .id = r[0].as<std::string>(),
                .title = r[2].as<std::string>(),
                .owner_user_id = r[3].as<std::string>(),
                .owner_name = r[4].as<std::string>(),
                .updated_at = r[5].as<std::string>(),
                .comments_count = r[6].as<int>(),
                .suggestions_count = r[7].as<int>(),
                .open_tasks_count = r[8].as<int>()
            };
        }

        auto dir_rows = tx.exec_params(
            R"(
            SELECT dm.directory_path, COALESCE(dm.owner_user_id::text, ''),
                   COALESCE(u.display_name, u.username, '')
            FROM directory_metadata dm
            LEFT JOIN users u ON dm.owner_user_id = u.id
            WHERE ($1 = '' AND strpos(dm.directory_path, '/') = 0) OR ($1 <> '' AND starts_with(dm.directory_path, $1 || '/'));
            )",
            clean_path
        );

        for (const auto& r : dir_rows) {
            dir_owners[r[0].as<std::string>()] = {r[1].as<std::string>(), r[2].as<std::string>()};
        }
        try {
            auto checkout_rows = tx.exec(
                "SELECT c.fs_path, c.user_id::text, u.username, u.display_name, "
                "       TO_CHAR(c.checked_out_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM document_checkouts c "
                "JOIN users u ON c.user_id = u.id;"
            );
            for (const auto& r : checkout_rows) {
                active_checkouts[r[0].as<std::string>()] = ActiveCheckout{
                    .user_id = r[1].as<std::string>(),
                    .username = r[2].as<std::string>(),
                    .display_name = r[3].as<std::string>(),
                    .checked_out_at = r[4].as<std::string>()
                };
            }
        } catch (...) {
            // Table may not exist yet or empty
        }
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] get_directory_dashboard DB query failed: " << e.what() << "\n";
    }

    nlohmann::json items = nlohmann::json::array();
    for (const auto& node : list_res.value()) {
        std::string doc_id = doc_metas.contains(node.relative_path) ? doc_metas[node.relative_path].id : "";
        auto child_access = check_access(user, doc_id, node.relative_path);
        if (child_access.has_value() && child_access.value() < db::AccessLevel::Read) {
            continue;
        }

        bool is_bundle_node = node.is_bundle && node.relative_path.ends_with(".bundle");
        nlohmann::json item;
        item["name"] = node.name;
        item["path"] = node.relative_path;
        item["is_directory"] = node.is_directory;
        item["is_bundle"] = is_bundle_node;
        item["size_bytes"] = node.size_bytes;

        std::string type = "file";
        if (is_bundle_node) type = "bundle";
        else if (node.is_directory) type = "directory";
        else if (node.name.ends_with(".md") || node.name.ends_with(".markdown")) type = "document";
        item["type"] = type;

        if (doc_metas.contains(node.relative_path) && (!node.is_directory || is_bundle_node)) {
            const auto& m = doc_metas[node.relative_path];
            item["id"] = m.id;
            item["title"] = m.title;
            item["owner_user_id"] = m.owner_user_id;
            item["owner_name"] = m.owner_name;
            item["updated_at"] = m.updated_at;
            item["comments_count"] = m.comments_count;
            item["suggestions_count"] = m.suggestions_count;
            item["open_tasks_count"] = m.open_tasks_count;
        } else {
            if (node.is_directory && dir_owners.contains(node.relative_path)) {
                item["owner_user_id"] = dir_owners[node.relative_path].first;
                item["owner_name"] = dir_owners[node.relative_path].second;
            } else {
                item["owner_user_id"] = "";
                item["owner_name"] = "";
            }
            item["comments_count"] = 0;
            item["suggestions_count"] = 0;
            item["open_tasks_count"] = 0;

            std::time_t tt = std::chrono::system_clock::to_time_t(node.last_modified);
            std::stringstream ss;
            ss << std::put_time(std::gmtime(&tt), "%Y-%m-%dT%H:%M:%SZ");
            item["updated_at"] = ss.str();
        }

        if (active_checkouts.contains(node.relative_path)) {
            const auto& co = active_checkouts[node.relative_path];
            item["checkout"] = nlohmann::json{
                {"is_checked_out", true},
                {"user_id", co.user_id},
                {"username", co.username},
                {"display_name", co.display_name},
                {"checked_out_at", co.checked_out_at},
                {"is_checked_out_by_me", (co.user_id == user.user_id)}
            };
        } else {
            item["checkout"] = nlohmann::json{
                {"is_checked_out", false}
            };
        }

        items.push_back(std::move(item));
    }

    nlohmann::json resp;
    resp["path"] = clean_path;
    resp["items"] = std::move(items);
    return resp;
}

Result<nlohmann::json> DocumentService::get_node_permissions(
    const std::string& target_type,
    const std::string& target_id,
    const std::string& dir_path,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    auto details_res = db::PermissionEngine::get_permission_details(
        conn_res->get(),
        user.user_id,
        target_type,
        target_id,
        dir_path
    );
    if (!details_res.has_value()) {
        return std::unexpected(details_res.error());
    }

    const auto& d = details_res.value();
    nlohmann::json res;
    res["target_type"] = d.target_type;
    res["target_id"] = d.target_id;
    res["target_path"] = d.target_path;
    res["effective_permission"] = db::to_string(d.effective_level);
    res["can_manage"] = d.can_manage;

    res["owner"] = {
        {"id", d.owner.id},
        {"name", d.owner.name},
        {"display_name", d.owner.display_name},
        {"is_team", d.owner.is_team}
    };

    res["explicit_grants"] = nlohmann::json::array();
    for (const auto& g : d.explicit_grants) {
        res["explicit_grants"].push_back({
            {"id", g.id},
            {"grantee_type", g.grantee_type},
            {"grantee_id", g.grantee_id},
            {"grantee_name", g.grantee_name},
            {"access_level", db::to_string(g.access_level)},
            {"is_inheritable", g.is_inheritable}
        });
    }

    res["inherited_grants"] = nlohmann::json::array();
    for (const auto& g : d.inherited_grants) {
        res["inherited_grants"].push_back({
            {"id", g.id},
            {"grantee_type", g.grantee_type},
            {"grantee_id", g.grantee_id},
            {"grantee_name", g.grantee_name},
            {"access_level", db::to_string(g.access_level)},
            {"inherited_from", g.inherited_from}
        });
    }

    return res;
}

Result<nlohmann::json> DocumentService::set_node_permission(
    const std::string& target_type,
    const std::string& target_id,
    const std::string& dir_path,
    const std::string& grantee_type,
    const std::string& grantee_id,
    const std::string& access_level,
    bool is_inheritable,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    auto details_res = db::PermissionEngine::get_permission_details(
        conn_res->get(),
        user.user_id,
        target_type,
        target_id,
        dir_path
    );
    if (!details_res.has_value() || !details_res.value().can_manage) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    std::string clean_lvl = access_level;
    for (auto& c : clean_lvl) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    if (clean_lvl != "READ" && clean_lvl != "COMMENT" && clean_lvl != "EDIT" && clean_lvl != "ADMIN") {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    std::string clean_grantee_type = grantee_type;
    for (auto& c : clean_grantee_type) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    if (clean_grantee_type != "USER" && clean_grantee_type != "TEAM" && clean_grantee_type != "EVERYONE") {
        return std::unexpected(ErrorCode::InvalidArgument);
    }
    if (clean_grantee_type != "EVERYONE" && grantee_id.empty()) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    try {
        pqxx::work tx(conn_res->get());
        if (target_type == "DOCUMENT") {
            if (clean_grantee_type == "EVERYONE") {
                tx.exec_params(
                    "DELETE FROM permissions WHERE target_type = 'DOCUMENT' AND target_id = $1::uuid AND grantee_type = 'EVERYONE'",
                    target_id
                );
                tx.exec_params(
                    "INSERT INTO permissions (target_type, target_id, grantee_type, grantee_id, access_level, is_inheritable) VALUES ('DOCUMENT', $1::uuid, 'EVERYONE', NULL, $2, $3)",
                    target_id,
                    clean_lvl,
                    is_inheritable
                );
            } else {
                tx.exec_params(
                    "DELETE FROM permissions WHERE target_type = 'DOCUMENT' AND target_id = $1::uuid AND grantee_type = $2 AND grantee_id = $3::uuid",
                    target_id,
                    clean_grantee_type,
                    grantee_id
                );
                tx.exec_params(
                    "INSERT INTO permissions (target_type, target_id, grantee_type, grantee_id, access_level, is_inheritable) VALUES ('DOCUMENT', $1::uuid, $2, $3::uuid, $4, $5)",
                    target_id,
                    clean_grantee_type,
                    grantee_id,
                    clean_lvl,
                    is_inheritable
                );
            }
        } else {
            std::string clean_dir = normalize_rel_path(dir_path);
            if (clean_grantee_type == "EVERYONE") {
                tx.exec_params(
                    "DELETE FROM permissions WHERE target_type = 'DIRECTORY' AND COALESCE(directory_path, '') = $1 AND grantee_type = 'EVERYONE'",
                    clean_dir
                );
                tx.exec_params(
                    "INSERT INTO permissions (target_type, directory_path, grantee_type, grantee_id, access_level, is_inheritable) VALUES ('DIRECTORY', $1, 'EVERYONE', NULL, $2, $3)",
                    clean_dir,
                    clean_lvl,
                    is_inheritable
                );
            } else {
                tx.exec_params(
                    "DELETE FROM permissions WHERE target_type = 'DIRECTORY' AND COALESCE(directory_path, '') = $1 AND grantee_type = $2 AND grantee_id = $3::uuid",
                    clean_dir,
                    clean_grantee_type,
                    grantee_id
                );
                tx.exec_params(
                    "INSERT INTO permissions (target_type, directory_path, grantee_type, grantee_id, access_level, is_inheritable) VALUES ('DIRECTORY', $1, $2, $3::uuid, $4, $5)",
                    clean_dir,
                    clean_grantee_type,
                    grantee_id,
                    clean_lvl,
                    is_inheritable
                );
            }
        }
        tx.commit();
        return get_node_permissions(target_type, target_id, dir_path, user);
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] set_node_permission failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<nlohmann::json> DocumentService::test_node_permission(
    const std::string& target_type,
    const std::string& target_id,
    const std::string& dir_path,
    const std::string& subject_type,
    const std::string& subject_id,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    auto details_res = db::PermissionEngine::get_permission_details(
        conn_res->get(),
        user.user_id,
        target_type,
        target_id,
        dir_path
    );
    if (!details_res.has_value() || (!details_res.value().can_manage && details_res.value().effective_level == db::AccessLevel::None)) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    std::string fs_path = dir_path;
    if (target_type == "DOCUMENT" && !target_id.empty()) {
        try {
            pqxx::read_transaction rtx(conn_res->get());
            auto row = rtx.exec_params("SELECT fs_path FROM documents WHERE id = $1::uuid;", target_id);
            if (!row.empty() && !row[0][0].is_null()) {
                fs_path = row[0][0].as<std::string>();
            }
        } catch (...) {}
    }

    auto test_res = db::PermissionEngine::test_permission(
        conn_res->get(),
        subject_type,
        subject_id,
        target_type,
        target_id,
        fs_path
    );
    if (!test_res.has_value()) {
        return std::unexpected(test_res.error());
    }

    const auto& t = test_res.value();
    nlohmann::json res = {
        {"target_type", t.target_type},
        {"target_id", t.target_id},
        {"target_path", t.target_path},
        {"subject_type", t.subject_type},
        {"subject_id", t.subject_id},
        {"subject_name", t.subject_name},
        {"effective_level", std::string(db::to_string(t.effective_level))},
        {"is_admin", t.is_system_admin},
        {"is_owner", t.is_owner},
        {"effective_teams", t.effective_teams}
    };

    res["matched_rules"] = nlohmann::json::array();
    for (const auto& r : t.matched_rules) {
        res["matched_rules"].push_back({
            {"source", r.source},
            {"level", std::string(db::to_string(r.level))},
            {"grantee_type", r.grantee_type},
            {"grantee_id", r.grantee_id},
            {"grantee_name", r.grantee_name},
            {"inherited_from", r.inherited_from},
            {"is_inheritable", r.is_inheritable},
            {"description", r.description}
        });
    }

    return res;
}

Result<void> DocumentService::delete_node_permission(
    int64_t permission_id,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());
        auto row = tx.exec_params(
            "SELECT target_type, COALESCE(target_id::text, ''), COALESCE(directory_path, '') FROM permissions WHERE id = $1",
            permission_id
        );
        if (row.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        std::string target_type = row[0][0].as<std::string>();
        std::string target_id = row[0][1].as<std::string>();
        std::string dir_path = row[0][2].as<std::string>();

        auto details = db::PermissionEngine::get_permission_details(
            conn_res->get(),
            user.user_id,
            target_type,
            target_id,
            dir_path
        );
        if (!details.has_value() || !details.value().can_manage) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        tx.exec_params("DELETE FROM permissions WHERE id = $1", permission_id);
        tx.commit();
        return {};
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] delete_node_permission failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::transfer_node_ownership(
    const std::string& target_type,
    const std::string& target_id,
    const std::string& dir_path,
    const std::string& new_owner_user_id,
    const std::string& new_owner_team_id,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    auto details = db::PermissionEngine::get_permission_details(
        conn_res->get(),
        user.user_id,
        target_type,
        target_id,
        dir_path
    );
    if (!details.has_value() || !details.value().can_manage) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    try {
        pqxx::work tx(conn_res->get());
        if (target_type == "DOCUMENT") {
            tx.exec_params(
                R"(
                UPDATE documents
                SET owner_user_id = NULLIF($2, '')::uuid,
                    owner_team_id = NULLIF($3, '')::uuid,
                    updated_at = NOW()
                WHERE id = $1::uuid
                )",
                target_id,
                new_owner_user_id,
                new_owner_team_id
            );
        } else {
            std::string clean_dir = normalize_rel_path(dir_path);
            tx.exec_params(
                R"(
                INSERT INTO directory_metadata (directory_path, owner_user_id, owner_team_id)
                VALUES ($1, NULLIF($2, '')::uuid, NULLIF($3, '')::uuid)
                ON CONFLICT (directory_path) DO UPDATE
                SET owner_user_id = NULLIF($2, '')::uuid,
                    owner_team_id = NULLIF($3, '')::uuid,
                    updated_at = NOW()
                )",
                clean_dir,
                new_owner_user_id,
                new_owner_team_id
            );
        }
        tx.commit();
        return {};
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] transfer_node_ownership failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<nlohmann::json> DocumentService::get_assignable_principals(
    const auth::UserIdentity& user
) {
    (void)user;
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());
        auto u_rows = tx.exec(
            "SELECT id::text, username, COALESCE(display_name, username) FROM users ORDER BY username ASC"
        );
        auto t_rows = tx.exec(
            "SELECT id::text, name, COALESCE(description, '') FROM teams ORDER BY name ASC"
        );

        nlohmann::json users = nlohmann::json::array();
        for (const auto& r : u_rows) {
            users.push_back({
                {"id", r[0].as<std::string>()},
                {"username", r[1].as<std::string>()},
                {"display_name", r[2].as<std::string>()}
            });
        }

        nlohmann::json teams = nlohmann::json::array();
        for (const auto& r : t_rows) {
            teams.push_back({
                {"id", r[0].as<std::string>()},
                {"name", r[1].as<std::string>()},
                {"description", r[2].as<std::string>()}
            });
        }

        return nlohmann::json{
            {"users", std::move(users)},
            {"teams", std::move(teams)}
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] get_assignable_principals failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<DocumentRevision> DocumentService::record_revision(
    const std::string& doc_id,
    const std::string& content,
    const std::string& author_id,
    const std::string& author_name,
    const nlohmann::json& metadata,
    const std::optional<std::string>& llm_model
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    if (!is_valid_utf8(content) || content.find('\0') != std::string::npos) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());

        // Check latest revision
        auto rev_rows = tx.exec_params(
            "SELECT id, revision_number, content, TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), llm_model "
            "FROM document_revisions "
            "WHERE document_id = $1::uuid "
            "ORDER BY revision_number DESC "
            "LIMIT 1;",
            doc_id
        );

        if (!rev_rows.empty()) {
            std::string last_content = rev_rows[0][2].as<std::string>();
            if (last_content == content) {
                // Content identical, return existing latest revision
                return DocumentRevision{
                    .id = rev_rows[0][0].as<std::string>(),
                    .document_id = doc_id,
                    .revision_number = rev_rows[0][1].as<int>(),
                    .author_id = author_id,
                    .author_name = author_name,
                    .content = content,
                    .created_at = rev_rows[0][3].as<std::string>(),
                    .byte_size = content.size(),
                    .is_latest = true,
                    .llm_model = rev_rows[0][4].is_null() ? std::nullopt : std::optional<std::string>(rev_rows[0][4].as<std::string>())
                };
            }
        }

        int next_rev = rev_rows.empty() ? 1 : (rev_rows[0][1].as<int>() + 1);
        std::string safe_author_name = author_name.empty() ? "Author" : author_name;
        const char* llm_model_ptr = llm_model.has_value() ? llm_model->c_str() : nullptr;

        pqxx::result ins_rows;
        if (!author_id.empty() && is_valid_uuid(author_id)) {
            ins_rows = tx.exec_params(
                "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content, metadata, llm_model) "
                "VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6::jsonb, $7) "
                "RETURNING id, TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
                doc_id, next_rev, author_id, safe_author_name, content, metadata.dump(), llm_model_ptr
            );
        } else {
            ins_rows = tx.exec_params(
                "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content, metadata, llm_model) "
                "VALUES ($1::uuid, $2, NULL, $3, $4, $5::jsonb, $6) "
                "RETURNING id, TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
                doc_id, next_rev, safe_author_name, content, metadata.dump(), llm_model_ptr
            );
        }

        std::string rev_id = ins_rows[0][0].as<std::string>();
        std::string created_at = ins_rows[0][1].as<std::string>();
        tx.commit();

        return DocumentRevision{
            .id = rev_id,
            .document_id = doc_id,
            .revision_number = next_rev,
            .author_id = author_id,
            .author_name = safe_author_name,
            .content = content,
            .created_at = created_at,
            .byte_size = content.size(),
            .is_latest = true,
            .llm_model = llm_model
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [REVISION] Failed to record revision: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::vector<DocumentRevision>> DocumentService::list_revisions(
    const std::string& doc_id,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);

    // Check read permission
    auto doc_res = get_document_by_id(doc_id, user);
    if (!doc_res.has_value()) {
        return std::unexpected(doc_res.error());
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());

        auto rows = tx.exec_params(
            "SELECT id, document_id, revision_number, COALESCE(author_id::text, ''), author_name, "
            "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), LENGTH(content), llm_model "
            "FROM document_revisions "
            "WHERE document_id = $1::uuid "
            "ORDER BY revision_number DESC;",
            doc_id
        );

        if (rows.empty()) {
            // Check if document is a binary file (e.g. PDF, PNG, etc.) or non-UTF-8.
            // A PDF or binary file is not text and cannot be stored in document_revisions.
            // For files with no text revision history, return empty revision list.
            if (is_binary_document(*doc_res)) {
                return std::vector<DocumentRevision>{};
            }

            // Seed revision 1 from existing document
            std::string author = user.display_name.empty() ? user.username : user.display_name;
            if (author.empty()) author = "Author";
            
            std::string owner = (!doc_res->owner_user_id.empty() && is_valid_uuid(doc_res->owner_user_id))
                ? doc_res->owner_user_id
                : user.user_id;

            pqxx::result ins_rows;
            if (!owner.empty() && is_valid_uuid(owner)) {
                ins_rows = tx.exec_params(
                    "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content) "
                    "VALUES ($1::uuid, 1, $2::uuid, $3, $4) "
                    "RETURNING id, TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
                    doc_id, owner, author, doc_res->content
                );
            } else {
                ins_rows = tx.exec_params(
                    "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content) "
                    "VALUES ($1::uuid, 1, NULL, $2, $3) "
                    "RETURNING id, TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
                    doc_id, author, doc_res->content
                );
            }
            tx.commit();

            return std::vector<DocumentRevision>{
                DocumentRevision{
                    .id = ins_rows[0][0].as<std::string>(),
                    .document_id = doc_id,
                    .revision_number = 1,
                    .author_id = owner,
                    .author_name = author,
                    .content = "",
                    .created_at = ins_rows[0][1].as<std::string>(),
                    .byte_size = doc_res->content.size(),
                    .is_latest = true
                }
            };
        }

        std::vector<DocumentRevision> result;
        result.reserve(rows.size());
        int max_rev = rows[0][2].as<int>();

        for (const auto& r : rows) {
            int rev_num = r[2].as<int>();
            result.push_back(DocumentRevision{
                .id = r[0].as<std::string>(),
                .document_id = r[1].as<std::string>(),
                .revision_number = rev_num,
                .author_id = r[3].as<std::string>(),
                .author_name = r[4].as<std::string>(),
                .content = "",
                .created_at = r[5].as<std::string>(),
                .byte_size = r[6].as<size_t>(),
                .is_latest = (rev_num == max_rev),
                .llm_model = r[7].is_null() ? std::nullopt : std::optional<std::string>(r[7].as<std::string>())
            });
        }
        return result;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [REVISION] Failed to list revisions: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<DocumentRevision> DocumentService::get_revision(
    const std::string& doc_id,
    int revision_number,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);

    // Check read permission
    auto doc_res = get_document_by_id(doc_id, user);
    if (!doc_res.has_value()) {
        return std::unexpected(doc_res.error());
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());

        auto rows = tx.exec_params(
            "SELECT id, document_id, revision_number, COALESCE(author_id::text, ''), author_name, "
            "       content, TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       (revision_number = (SELECT MAX(revision_number) FROM document_revisions WHERE document_id = $1::uuid)), "
            "       llm_model "
            "FROM document_revisions "
            "WHERE document_id = $1::uuid AND revision_number = $2;",
            doc_id, revision_number
        );

        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        const auto& r = rows[0];
        std::string content = r[5].as<std::string>();
        return DocumentRevision{
            .id = r[0].as<std::string>(),
            .document_id = r[1].as<std::string>(),
            .revision_number = r[2].as<int>(),
            .author_id = r[3].as<std::string>(),
            .author_name = r[4].as<std::string>(),
            .content = content,
            .created_at = r[6].as<std::string>(),
            .byte_size = content.size(),
            .is_latest = r[7].as<bool>(),
            .llm_model = r[8].is_null() ? std::nullopt : std::optional<std::string>(r[8].as<std::string>())
        };
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [REVISION] Failed to get revision: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::reconcile_document_mentions(
    pqxx::transaction_base& tx,
    const std::string& document_id,
    const std::string& author_id,
    std::string_view content
) {
    if (document_id.empty() || !is_valid_uuid(document_id)) {
        return {};
    }

    try {
        auto mentions = EntityExtractor::extract_mentions(content);
        std::unordered_set<std::string> current_fingerprints;

        for (const auto& m : mentions) {
            current_fingerprints.insert(m.fingerprint);

            // Lookup recipient username in database
            auto user_rows = tx.exec_params(
                "SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1;",
                m.username
            );

            if (user_rows.empty()) {
                continue; // User does not exist in CME
            }

            std::string recipient_id = user_rows[0][0].as<std::string>();

            // Upsert mention row:
            // ON CONFLICT: leaves existing status (e.g. ACKNOWLEDGED) unchanged!
            if (!author_id.empty() && is_valid_uuid(author_id)) {
                tx.exec_params(
                    "INSERT INTO document_mentions ("
                    "  document_id, recipient_id, author_id, heading_anchor, context_snippet, fingerprint, status, is_active"
                    ") VALUES ("
                    "  $1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 'UNREAD', TRUE"
                    ") ON CONFLICT (document_id, recipient_id, fingerprint) DO UPDATE SET "
                    "  is_active = TRUE, "
                    "  heading_anchor = EXCLUDED.heading_anchor, "
                    "  context_snippet = EXCLUDED.context_snippet;",
                    document_id, recipient_id, author_id, m.heading_anchor, m.context_snippet, m.fingerprint
                );
            } else {
                tx.exec_params(
                    "INSERT INTO document_mentions ("
                    "  document_id, recipient_id, author_id, heading_anchor, context_snippet, fingerprint, status, is_active"
                    ") VALUES ("
                    "  $1::uuid, $2::uuid, NULL, $3, $4, $5, 'UNREAD', TRUE"
                    ") ON CONFLICT (document_id, recipient_id, fingerprint) DO UPDATE SET "
                    "  is_active = TRUE, "
                    "  heading_anchor = EXCLUDED.heading_anchor, "
                    "  context_snippet = EXCLUDED.context_snippet;",
                    document_id, recipient_id, m.heading_anchor, m.context_snippet, m.fingerprint
                );
            }
        }

        // Mark mentions removed from text as inactive
        if (current_fingerprints.empty()) {
            tx.exec_params(
                "UPDATE document_mentions SET is_active = FALSE WHERE document_id = $1::uuid AND is_active = TRUE;",
                document_id
            );
        } else {
            auto active_rows = tx.exec_params(
                "SELECT id, fingerprint FROM document_mentions WHERE document_id = $1::uuid AND is_active = TRUE;",
                document_id
            );
            for (const auto& row : active_rows) {
                std::string mention_id = row[0].as<std::string>();
                std::string fp = row[1].as<std::string>();
                if (!current_fingerprints.contains(fp)) {
                    tx.exec_params(
                        "UPDATE document_mentions SET is_active = FALSE WHERE id = $1::uuid;",
                        mention_id
                    );
                }
            }
        }

        return {};
    } catch (const std::exception& e) {
        std::cerr << "[WARN] [MENTIONS] Failed to reconcile mentions for doc " << document_id << ": " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<ListMentionsResult> DocumentService::list_mentions(
    const std::string& recipient_id,
    const std::string& status_filter,
    size_t limit,
    size_t offset
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    if (recipient_id.empty() || !is_valid_uuid(recipient_id)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());
        ListMentionsResult result;

        // 1. Get total unread count
        auto count_row = tx.exec_params(
            "SELECT COUNT(*) FROM document_mentions "
            "WHERE recipient_id = $1::uuid AND is_active = TRUE AND status = 'UNREAD';",
            recipient_id
        );
        if (!count_row.empty()) {
            result.total_unread = count_row[0][0].as<int64_t>();
        }

        // 2. Fetch mentions
        pqxx::result rows;
        std::string upper_filter = status_filter;
        for (auto& c : upper_filter) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));

        if (upper_filter == "ALL") {
            rows = tx.exec_params(
                "SELECT dm.id::text, dm.document_id::text, COALESCE(d.title, ''), COALESCE(d.fs_path, ''), "
                "       dm.recipient_id::text, COALESCE(dm.author_id::text, ''), COALESCE(u.username, 'Collaborator'), "
                "       dm.heading_anchor, dm.context_snippet, dm.fingerprint, dm.status, dm.is_active, "
                "       TO_CHAR(dm.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                "       TO_CHAR(dm.acknowledged_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM document_mentions dm "
                "LEFT JOIN documents d ON dm.document_id = d.id "
                "LEFT JOIN users u ON dm.author_id = u.id "
                "WHERE dm.recipient_id = $1::uuid AND dm.is_active = TRUE "
                "ORDER BY dm.created_at DESC "
                "LIMIT $2 OFFSET $3;",
                recipient_id, limit, offset
            );
        } else {
            std::string match_status = (upper_filter == "ACKNOWLEDGED") ? "ACKNOWLEDGED" : "UNREAD";
            rows = tx.exec_params(
                "SELECT dm.id::text, dm.document_id::text, COALESCE(d.title, ''), COALESCE(d.fs_path, ''), "
                "       dm.recipient_id::text, COALESCE(dm.author_id::text, ''), COALESCE(u.username, 'Collaborator'), "
                "       dm.heading_anchor, dm.context_snippet, dm.fingerprint, dm.status, dm.is_active, "
                "       TO_CHAR(dm.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
                "       TO_CHAR(dm.acknowledged_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                "FROM document_mentions dm "
                "LEFT JOIN documents d ON dm.document_id = d.id "
                "LEFT JOIN users u ON dm.author_id = u.id "
                "WHERE dm.recipient_id = $1::uuid AND dm.is_active = TRUE AND dm.status = $2 "
                "ORDER BY dm.created_at DESC "
                "LIMIT $3 OFFSET $4;",
                recipient_id, match_status, limit, offset
            );
        }

        for (const auto& r : rows) {
            DocumentMentionRecord rec;
            rec.id = r[0].as<std::string>();
            rec.document_id = r[1].as<std::string>();
            rec.document_title = r[2].as<std::string>();
            rec.document_path = r[3].as<std::string>();
            rec.recipient_id = r[4].as<std::string>();
            rec.author_id = r[5].as<std::string>();
            rec.author_username = r[6].as<std::string>();
            rec.heading_anchor = r[7].is_null() ? "" : r[7].as<std::string>();
            rec.context_snippet = r[8].is_null() ? "" : r[8].as<std::string>();
            rec.fingerprint = r[9].as<std::string>();
            rec.status = r[10].as<std::string>();
            rec.is_active = r[11].as<bool>();
            rec.created_at = r[12].is_null() ? "" : r[12].as<std::string>();
            rec.acknowledged_at = r[13].is_null() ? "" : r[13].as<std::string>();
            result.mentions.push_back(std::move(rec));
        }

        return result;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [MENTIONS] list_mentions failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<int64_t> DocumentService::get_unread_mentions_count(
    const std::string& recipient_id
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    if (recipient_id.empty() || !is_valid_uuid(recipient_id)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());
        auto row = tx.exec_params(
            "SELECT COUNT(*) FROM document_mentions "
            "WHERE recipient_id = $1::uuid AND is_active = TRUE AND status = 'UNREAD';",
            recipient_id
        );
        int64_t count = 0;
        if (!row.empty()) {
            count = row[0][0].as<int64_t>();
        }
        return count;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [MENTIONS] get_unread_mentions_count failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::acknowledge_mention(
    const std::string& mention_id,
    const std::string& recipient_id
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    if (mention_id.empty() || !is_valid_uuid(mention_id) || recipient_id.empty() || !is_valid_uuid(recipient_id)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());
        auto res = tx.exec_params(
            "UPDATE document_mentions SET status = 'ACKNOWLEDGED', acknowledged_at = NOW() "
            "WHERE id = $1::uuid AND recipient_id = $2::uuid AND is_active = TRUE RETURNING id;",
            mention_id, recipient_id
        );
        if (res.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }
        tx.commit();
        return {};
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [MENTIONS] acknowledge_mention failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<int64_t> DocumentService::acknowledge_all_mentions(
    const std::string& recipient_id
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    if (recipient_id.empty() || !is_valid_uuid(recipient_id)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());
        auto res = tx.exec_params(
            "UPDATE document_mentions SET status = 'ACKNOWLEDGED', acknowledged_at = NOW() "
            "WHERE recipient_id = $1::uuid AND status = 'UNREAD' AND is_active = TRUE;",
            recipient_id
        );
        int64_t count = res.affected_rows();
        tx.commit();
        return count;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [MENTIONS] acknowledge_all_mentions failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<nlohmann::json> DocumentService::get_mention_candidates(
    const std::string& query
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());
        std::string pattern = query.empty() ? "%" : (query + "%");
        auto rows = tx.exec_params(
            "SELECT id::text, username, COALESCE(display_name, username) "
            "FROM users "
            "WHERE LOWER(username) LIKE LOWER($1) OR LOWER(COALESCE(display_name, '')) LIKE LOWER($1) "
            "ORDER BY username ASC LIMIT 20;",
            pattern
        );

        nlohmann::json candidates = nlohmann::json::array();
        for (const auto& r : rows) {
            candidates.push_back({
                {"id", r[0].as<std::string>()},
                {"username", r[1].as<std::string>()},
                {"display_name", r[2].as<std::string>()}
            });
        }
        return candidates;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [MENTIONS] get_mention_candidates failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::reconcile_document_tags(
    pqxx::transaction_base& tx,
    const std::string& document_id,
    std::string_view content
) {
    if (document_id.empty() || !is_valid_uuid(document_id)) {
        return {};
    }

    try {
        auto tags = EntityExtractor::extract_tags(content);

        // Clear existing tags for this document
        tx.exec_params(
            "DELETE FROM document_tags WHERE document_id = $1::uuid;",
            document_id
        );

        if (tags.empty()) {
            return {};
        }

        // Deduplicate tags on (tag, heading_anchor, line_number)
        std::unordered_set<std::string> seen;
        for (const auto& t : tags) {
            std::string key = t.tag + ":" + t.heading_anchor + ":" + std::to_string(t.line_number);
            if (!seen.insert(key).second) {
                continue;
            }

            tx.exec_params(
                "INSERT INTO document_tags (document_id, tag, heading_anchor, line_number) "
                "VALUES ($1::uuid, $2, $3, $4) "
                "ON CONFLICT (document_id, tag, heading_anchor, line_number) DO NOTHING;",
                document_id, t.tag, t.heading_anchor, static_cast<int>(t.line_number)
            );
        }

        return {};
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [TAGS] reconcile_document_tags failed for doc "
                  << document_id << ": " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::reconcile_document_tasks(
    pqxx::transaction_base& tx,
    const std::string& document_id,
    std::string_view content
) {
    if (document_id.empty() || !is_valid_uuid(document_id)) {
        return {};
    }

    try {
        auto tasks = EntityExtractor::extract_tasks(content);
        std::unordered_set<std::string> current_fps;

        for (const auto& task : tasks) {
            current_fps.insert(task.fingerprint);

            // Assignee lookup by username
            std::string assignee_id_str = "";
            if (task.assignee_username.has_value() && !task.assignee_username->empty()) {
                auto u_rows = tx.exec_params(
                    "SELECT id::text FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1;",
                    task.assignee_username.value()
                );
                if (!u_rows.empty()) {
                    assignee_id_str = u_rows[0][0].as<std::string>();
                }
            }

            // Due date string
            std::string due_ts_str = "";
            if (task.due_date.has_value() && !task.due_date->empty()) {
                due_ts_str = task.due_date.value() + " 00:00:00Z";
            }

            // Check if existing markdown task with this fingerprint exists
            auto existing = tx.exec_params(
                "SELECT id::text, is_completed FROM tasks WHERE document_id = $1::uuid AND fingerprint = $2 AND source = 'markdown';",
                document_id, task.fingerprint
            );

            if (existing.empty()) {
                tx.exec_params(
                    "INSERT INTO tasks ("
                    "  document_id, description, is_completed, source, line_number, raw_line, heading_anchor, fingerprint, assignee_id, due_date, completed_at"
                    ") VALUES ("
                    "  $1::uuid, $2, $3, 'markdown', $4, $5, $6, $7, "
                    "  (CASE WHEN $8 = '' THEN NULL ELSE $8::uuid END), "
                    "  (CASE WHEN $9 = '' THEN NULL ELSE $9::timestamptz END), "
                    "  (CASE WHEN $3 THEN NOW() ELSE NULL END)"
                    ");",
                    document_id,
                    task.description,
                    task.is_completed,
                    static_cast<int>(task.line_number),
                    task.raw_line,
                    task.heading_anchor,
                    task.fingerprint,
                    assignee_id_str,
                    due_ts_str
                );
            } else {
                tx.exec_params(
                    "UPDATE tasks SET "
                    "  description = $1, "
                    "  is_completed = $2, "
                    "  line_number = $3, "
                    "  raw_line = $4, "
                    "  heading_anchor = $5, "
                    "  assignee_id = (CASE WHEN $6 = '' THEN NULL ELSE $6::uuid END), "
                    "  due_date = (CASE WHEN $7 = '' THEN NULL ELSE $7::timestamptz END), "
                    "  completed_at = (CASE WHEN $2 THEN COALESCE(completed_at, NOW()) ELSE NULL END) "
                    "WHERE id = $8::uuid;",
                    task.description,
                    task.is_completed,
                    static_cast<int>(task.line_number),
                    task.raw_line,
                    task.heading_anchor,
                    assignee_id_str,
                    due_ts_str,
                    existing[0][0].as<std::string>()
                );
            }
        }

        // Delete removed markdown tasks
        if (current_fps.empty()) {
            tx.exec_params(
                "DELETE FROM tasks WHERE document_id = $1::uuid AND source = 'markdown';",
                document_id
            );
        } else {
            auto old_rows = tx.exec_params(
                "SELECT id::text, fingerprint FROM tasks WHERE document_id = $1::uuid AND source = 'markdown';",
                document_id
            );
            for (const auto& row : old_rows) {
                if (!current_fps.contains(row[1].as<std::string>())) {
                    tx.exec_params("DELETE FROM tasks WHERE id = $1::uuid;", row[0].as<std::string>());
                }
            }
        }

        return {};
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [TASKS] reconcile_document_tasks failed for doc "
                  << document_id << ": " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::reconcile_document_links(
    pqxx::transaction_base& tx,
    const std::string& document_id,
    std::string_view content
) {
    if (document_id.empty() || !is_valid_uuid(document_id)) {
        return {};
    }

    try {
        auto links = EntityExtractor::extract_links(content);

        // Clear existing links for this document
        tx.exec_params(
            "DELETE FROM document_links WHERE source_doc_id = $1::uuid;",
            document_id
        );

        if (links.empty()) {
            return {};
        }

        // Deduplicate links on (target_norm, target_stem, is_embed, line_number)
        std::unordered_set<std::string> seen;
        for (const auto& l : links) {
            std::string key = l.target_norm + ":" + l.target_stem + ":" +
                              (l.is_embed ? "1" : "0") + ":" + std::to_string(l.line_number);
            if (!seen.insert(key).second) {
                continue;
            }

            tx.exec_params(
                "INSERT INTO document_links (source_doc_id, target_raw, target_norm, target_stem, link_type, is_embed, line_number) "
                "VALUES ($1::uuid, $2, $3, $4, $5, $6, $7) "
                "ON CONFLICT (source_doc_id, target_norm, target_stem, is_embed, line_number) DO NOTHING;",
                document_id,
                l.raw_target,
                l.target_norm,
                l.target_stem,
                l.link_type,
                l.is_embed,
                static_cast<int>(l.line_number)
            );
        }

        return {};
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [LINKS] reconcile_document_links failed for doc "
                  << document_id << ": " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<size_t> DocumentService::repopulate_links_index() {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    size_t indexed_count = 0;
    try {
        std::vector<std::pair<std::string, std::string>> docs;
        {
            pqxx::read_transaction rtx(conn_res->get());
            auto rows = rtx.exec("SELECT id::text, fs_path FROM documents WHERE fs_path NOT LIKE '.trash/%';");
            for (const auto& r : rows) {
                docs.emplace_back(r[0].as<std::string>(), r[1].as<std::string>());
            }
        }

        for (const auto& [doc_id, fs_path] : docs) {
            std::string lower_path = fs_path;
            std::transform(lower_path.begin(), lower_path.end(), lower_path.begin(),
                           [](unsigned char c){ return std::tolower(c); });
            bool is_bundle = fs_path.ends_with(".bundle") || (storage_ && storage_->is_bundle(fs_path).value_or(false));
            bool is_md = is_bundle || lower_path.ends_with(".md") || lower_path.ends_with(".markdown");
            if (!is_md) continue;

            std::string content_file = is_bundle ? (fs_path + "/index.md") : fs_path;
            auto content_res = storage_->read_file(content_file);
            if (!content_res.has_value()) continue;

            const std::string& content = content_res.value();
            if (content.find("[[") == std::string::npos && content.find("](") == std::string::npos) continue;

            pqxx::work tx(conn_res->get());
            reconcile_document_links(tx, doc_id, content);
            tx.commit();
            indexed_count++;
        }

        return indexed_count;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [LINKS] repopulate_links_index failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::reconcile_document_search_index(
    pqxx::transaction_base& tx,
    const std::string& document_id,
    std::string_view content
) {
    if (document_id.empty()) {
        return {};
    }

    // Skip indexing if content contains null bytes or is not valid UTF-8
    if (content.find('\0') != std::string_view::npos || !is_valid_utf8(content)) {
        try {
            tx.exec_params(
                "DELETE FROM document_search_index WHERE document_id = $1::uuid;",
                document_id
            );
        } catch (const std::exception& e) {
            std::cerr << "[WARN] [SEARCH] Failed to remove binary document from search index: " << e.what() << "\n";
        }
        return {};
    }

    try {
        std::string safe_content;
        if (content.size() > 2 * 1024 * 1024) {
            safe_content = std::string(content.substr(0, 2 * 1024 * 1024));
        } else {
            safe_content = std::string(content);
        }

        tx.exec_params(
            "INSERT INTO document_search_index (document_id, content, tsv) "
            "VALUES ("
            "    $1::uuid, "
            "    $2, "
            "    setweight(to_tsvector('english', COALESCE((SELECT title FROM documents WHERE id = $1::uuid), '')), 'A') || "
            "    setweight(to_tsvector('english', left($2, 500000)), 'B') "
            ") "
            "ON CONFLICT (document_id) DO UPDATE SET "
            "    content = EXCLUDED.content, "
            "    tsv = EXCLUDED.tsv;",
            document_id,
            safe_content
        );
        return {};
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [SEARCH] reconcile_document_search_index failed for doc "
                  << document_id << ": " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<size_t> DocumentService::repopulate_search_index() {
    if (!storage_ || !db_pool_) {
        return std::unexpected(ErrorCode::DatabaseError);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) {
        return std::unexpected(conn_res.error());
    }

    size_t indexed_count = 0;
    try {
        std::vector<std::pair<std::string, std::string>> docs;
        {
            pqxx::read_transaction rtx(conn_res->get());
            auto rows = rtx.exec(
                "SELECT d.id::text, d.fs_path "
                "FROM documents d "
                "LEFT JOIN document_search_index s ON s.document_id = d.id "
                "WHERE d.fs_path NOT LIKE '.trash/%' AND s.document_id IS NULL;"
            );
            for (const auto& r : rows) {
                docs.emplace_back(r[0].as<std::string>(), r[1].as<std::string>());
            }
        }

        for (const auto& [doc_id, fs_path] : docs) {
            if (is_binary_path(fs_path)) continue;

            bool is_bundle = fs_path.ends_with(".bundle") || (storage_ && storage_->is_bundle(fs_path).value_or(false));
            std::string content_file = is_bundle ? (fs_path + "/index.md") : fs_path;
            auto content_res = storage_->read_file(content_file);
            if (!content_res.has_value()) continue;

            const std::string& content = content_res.value();
            if (content.find('\0') != std::string::npos || !is_valid_utf8(content)) continue;

            pqxx::work tx(conn_res->get());
            reconcile_document_search_index(tx, doc_id, content);
            tx.commit();
            indexed_count++;
        }

        return indexed_count;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [SEARCH] repopulate_search_index failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

void DocumentService::start_link_index_warmup() {
    if (!storage_ || !db_pool_) return;

    std::thread([this]() {
        try {
            auto conn_res = db_pool_->acquire();
            if (!conn_res.has_value()) {
                std::cerr << "[WARN] [LINKS] Warmup unable to acquire DB connection\n";
                return;
            }

            bool needs_links_warmup = false;
            bool needs_search_warmup = false;
            {
                pqxx::read_transaction rtx(conn_res->get());
                auto l_cnt = rtx.exec("SELECT COUNT(*) FROM document_links;");
                auto s_cnt = rtx.exec("SELECT COUNT(*) FROM document_search_index;");
                auto d_cnt = rtx.exec("SELECT COUNT(*) FROM documents WHERE fs_path NOT LIKE '.trash/%';");
                int64_t links_count = l_cnt.empty() ? 0 : l_cnt[0][0].as<int64_t>();
                int64_t search_count = s_cnt.empty() ? 0 : s_cnt[0][0].as<int64_t>();
                int64_t docs_count = d_cnt.empty() ? 0 : d_cnt[0][0].as<int64_t>();
                if (links_count == 0 && docs_count > 0) {
                    needs_links_warmup = true;
                }
                if (search_count == 0 && docs_count > 0) {
                    needs_search_warmup = true;
                }
            }

            if (needs_links_warmup) {
                std::cout << "[INFO] [LINKS] Document links cache is empty. Starting background indexing...\n";
                auto start_time = std::chrono::steady_clock::now();
                auto res = repopulate_links_index();
                auto elapsed_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::steady_clock::now() - start_time
                ).count();
                if (res.has_value()) {
                    std::cout << "[INFO] [LINKS] Background indexing complete: scanned "
                              << res.value() << " document(s) in " << elapsed_ms << "ms.\n";
                } else {
                    std::cerr << "[WARN] [LINKS] Background indexing failed.\n";
                }
            }

            if (needs_search_warmup) {
                std::cout << "[INFO] [SEARCH] Document search index is empty. Starting background indexing...\n";
                auto start_time = std::chrono::steady_clock::now();
                auto res = repopulate_search_index();
                auto elapsed_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::steady_clock::now() - start_time
                ).count();
                if (res.has_value()) {
                    std::cout << "[INFO] [SEARCH] Background search indexing complete: indexed "
                              << res.value() << " document(s) in " << elapsed_ms << "ms.\n";
                } else {
                    std::cerr << "[WARN] [SEARCH] Background search indexing failed.\n";
                }
            }
        } catch (const std::exception& e) {
            std::cerr << "[ERROR] Warmup thread failed: " << e.what() << "\n";
        }
    }).detach();
}

Result<std::vector<TagSummary>> DocumentService::list_tags(
    const auth::UserIdentity& user,
    const std::string& query
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());

        std::string pattern = query.empty() ? "%" : ("%" + query + "%");
        auto rows = tx.exec_params(
            "SELECT dt.tag, dt.document_id::text, COALESCE(d.fs_path, ''), COUNT(dt.id) "
            "FROM document_tags dt "
            "JOIN documents d ON dt.document_id = d.id "
            "WHERE d.fs_path NOT LIKE '.trash/%' AND LOWER(dt.tag) LIKE LOWER($1) "
            "GROUP BY dt.tag, dt.document_id, d.fs_path "
            "ORDER BY dt.tag ASC;",
            pattern
        );

        struct TagAccumulator {
            std::string tag;
            std::unordered_set<std::string> document_ids;
            int total_occurrences{0};
        };
        std::map<std::string, TagAccumulator> tag_map;

        for (const auto& r : rows) {
            std::string tag = r[0].as<std::string>();
            std::string doc_id = r[1].as<std::string>();
            std::string fs_path = r[2].as<std::string>();
            int occ_count = r[3].as<int>();

            // Verify user read permission on the document
            auto access = check_access(user, doc_id, fs_path);
            if (!access.has_value() || access.value() < db::AccessLevel::Read) {
                continue;
            }

            auto& acc = tag_map[tag];
            acc.tag = tag;
            acc.document_ids.insert(doc_id);
            acc.total_occurrences += occ_count;
        }

        std::vector<TagSummary> result;
        result.reserve(tag_map.size());
        for (auto& [_, acc] : tag_map) {
            TagSummary sum;
            sum.tag = std::move(acc.tag);
            sum.document_count = static_cast<int>(acc.document_ids.size());
            sum.occurrence_count = acc.total_occurrences;
            result.push_back(std::move(sum));
        }

        // Sort by document_count DESC, then tag ASC
        std::sort(result.begin(), result.end(), [](const TagSummary& a, const TagSummary& b) {
            if (a.document_count != b.document_count) {
                return a.document_count > b.document_count;
            }
            return a.tag < b.tag;
        });

        return result;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [TAGS] list_tags failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<TagDocumentsResult> DocumentService::get_tag_documents(
    const auth::UserIdentity& user,
    const std::string& raw_tag
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    std::string tag = raw_tag;
    if (tag.starts_with('#')) tag.erase(0, 1);
    for (auto& c : tag) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

    try {
        pqxx::read_transaction tx(conn_res->get());

        auto rows = tx.exec_params(
            "SELECT dt.document_id::text, COALESCE(d.title, ''), COALESCE(d.fs_path, ''), "
            "       TO_CHAR(d.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "       COALESCE(dt.heading_anchor, ''), dt.line_number "
            "FROM document_tags dt "
            "JOIN documents d ON dt.document_id = d.id "
            "WHERE LOWER(dt.tag) = LOWER($1) AND d.fs_path NOT LIKE '.trash/%' "
            "ORDER BY d.updated_at DESC, dt.line_number ASC;",
            tag
        );

        TagDocumentsResult result;
        result.tag = tag;

        std::map<std::string, DocumentTagMatch> doc_map;
        std::vector<std::string> doc_order;

        for (const auto& r : rows) {
            std::string doc_id = r[0].as<std::string>();
            std::string title = r[1].as<std::string>();
            std::string fs_path = r[2].as<std::string>();
            std::string updated_at = r[3].as<std::string>();
            std::string heading_anchor = r[4].as<std::string>();
            int line_number = r[5].as<int>();

            // Check read permission
            auto access = check_access(user, doc_id, fs_path);
            if (!access.has_value() || access.value() < db::AccessLevel::Read) {
                continue;
            }

            auto it = doc_map.find(doc_id);
            if (it == doc_map.end()) {
                doc_order.push_back(doc_id);
                DocumentTagMatch match;
                match.document_id = doc_id;
                match.document_title = title.empty() ? fs_path : title;
                match.document_path = fs_path;
                match.updated_at = updated_at;
                match.occurrence_count = 1;
                match.occurrences.push_back({heading_anchor, line_number});
                doc_map.emplace(doc_id, std::move(match));
            } else {
                it->second.occurrence_count++;
                it->second.occurrences.push_back({heading_anchor, line_number});
            }
        }

        result.documents.reserve(doc_order.size());
        for (const auto& doc_id : doc_order) {
            result.documents.push_back(std::move(doc_map[doc_id]));
        }
        result.total_documents = static_cast<int>(result.documents.size());

        return result;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [TAGS] get_tag_documents failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<DocumentCheckout> DocumentService::checkout_document(
    const std::string& path,
    const auth::UserIdentity& user,
    const nlohmann::json& metadata
) {
    if (!storage_ || !db_pool_) return std::unexpected(ErrorCode::DatabaseError);

    std::string clean_path = normalize_rel_path(path);
    if (clean_path.empty() || has_path_traversal(clean_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    if (!storage_->exists(clean_path).value_or(false)) {
        return std::unexpected(ErrorCode::NotFound);
    }

    auto access_res = check_access(user, "", clean_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Edit) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());

        std::filesystem::path fp(clean_path);
        std::string filename = fp.filename().string();

        auto doc_rows = tx.exec_params(
            "SELECT id::text FROM documents WHERE fs_path = $1;",
            clean_path
        );
        std::string doc_id;
        if (doc_rows.empty()) {
            auto ins_doc = tx.exec_params(
                "INSERT INTO documents (fs_path, title, owner_user_id) "
                "VALUES ($1, $2, NULLIF($3, '')::uuid) "
                "ON CONFLICT (fs_path) DO UPDATE SET updated_at = NOW() "
                "RETURNING id::text;",
                clean_path, filename, user.user_id
            );
            doc_id = ins_doc[0][0].as<std::string>();
        } else {
            doc_id = doc_rows[0][0].as<std::string>();
        }

        // Check existing checkout status
        auto chk_rows = tx.exec_params(
            "SELECT c.id::text, c.user_id::text, u.username, COALESCE(u.display_name, u.username), "
            "       TO_CHAR(c.checked_out_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), c.metadata "
            "FROM document_checkouts c "
            "JOIN users u ON c.user_id = u.id "
            "WHERE c.fs_path = $1;",
            clean_path
        );

        if (!chk_rows.empty()) {
            std::string lock_user_id = chk_rows[0][1].as<std::string>();
            if (lock_user_id != user.user_id) {
                return std::unexpected(ErrorCode::Conflict);
            }
            DocumentCheckout co;
            co.id = chk_rows[0][0].as<std::string>();
            co.document_id = doc_id;
            co.fs_path = clean_path;
            co.user_id = lock_user_id;
            co.username = chk_rows[0][2].as<std::string>();
            co.display_name = chk_rows[0][3].as<std::string>();
            co.checked_out_at = chk_rows[0][4].as<std::string>();
            try {
                co.metadata = nlohmann::json::parse(chk_rows[0][5].as<std::string>());
            } catch (...) {
                co.metadata = nlohmann::json::object();
            }
            return co;
        }

        std::string meta_str = metadata.is_null() ? "{}" : metadata.dump();
        auto ins_chk = tx.exec_params(
            "INSERT INTO document_checkouts (document_id, fs_path, user_id, metadata) "
            "VALUES ($1::uuid, $2, $3::uuid, $4::jsonb) "
            "RETURNING id::text, TO_CHAR(checked_out_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
            doc_id, clean_path, user.user_id, meta_str
        );
        tx.commit();

        DocumentCheckout co;
        co.id = ins_chk[0][0].as<std::string>();
        co.document_id = doc_id;
        co.fs_path = clean_path;
        co.user_id = user.user_id;
        co.username = user.username;
        co.display_name = user.display_name.empty() ? user.username : user.display_name;
        co.checked_out_at = ins_chk[0][1].as<std::string>();
        co.metadata = metadata;
        return co;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [CHECKOUT] checkout_document failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<void> DocumentService::cancel_checkout(
    const std::string& path,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);

    std::string clean_path = normalize_rel_path(path);
    if (clean_path.empty() || has_path_traversal(clean_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());

        auto rows = tx.exec_params(
            "SELECT user_id::text FROM document_checkouts WHERE fs_path = $1;",
            clean_path
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        std::string lock_user_id = rows[0][0].as<std::string>();
        if (!user.is_system_admin && lock_user_id != user.user_id) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        tx.exec_params(
            "DELETE FROM document_checkouts WHERE fs_path = $1;",
            clean_path
        );
        tx.commit();
        return {};
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [CHECKOUT] cancel_checkout failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<DocumentRecord> DocumentService::checkin_document(
    const std::string& path,
    std::string_view new_data,
    const std::string& change_summary,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) return std::unexpected(ErrorCode::DatabaseError);

    std::string clean_path = normalize_rel_path(path);
    if (clean_path.empty() || has_path_traversal(clean_path)) {
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::work tx(conn_res->get());

        auto chk_rows = tx.exec_params(
            "SELECT c.id::text, c.user_id::text, COALESCE(c.document_id::text, '') "
            "FROM document_checkouts c "
            "WHERE c.fs_path = $1;",
            clean_path
        );
        if (chk_rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }

        std::string lock_user_id = chk_rows[0][1].as<std::string>();
        if (!user.is_system_admin && lock_user_id != user.user_id) {
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        std::string doc_id = chk_rows[0][2].as<std::string>();
        if (doc_id.empty()) {
            auto d_rows = tx.exec_params(
                "SELECT id::text FROM documents WHERE fs_path = $1;",
                clean_path
            );
            if (!d_rows.empty()) {
                doc_id = d_rows[0][0].as<std::string>();
            }
        }

        std::filesystem::path fp(clean_path);
        std::string filename = fp.filename().string();

        // 1. Read existing file from storage to archive in history
        auto old_content_res = storage_->read_file(clean_path);
        std::string old_content = old_content_res.value_or("");
        size_t old_size = old_content.size();

        // Determine revision number
        auto rev_num_rows = tx.exec_params(
            "SELECT COALESCE(MAX(revision_number), 0) + 1 FROM binary_revisions WHERE fs_path = $1;",
            clean_path
        );
        int next_rev = rev_num_rows[0][0].as<int>();

        // 2. Save old version to .cme/history/<doc_id>/rev_<N>_<filename>
        std::string history_rel_dir = ".cme/history/" + (!doc_id.empty() ? doc_id : "unindexed");
        std::string history_file = history_rel_dir + "/rev_" + std::to_string(next_rev) + "_" + filename;

        storage_->create_directory(history_rel_dir);
        if (!old_content.empty()) {
            storage_->write_file(history_file, old_content, true);
        }

        // 3. Record in binary_revisions table
        std::string author_name = user.display_name.empty() ? user.username : user.display_name;
        if (!doc_id.empty()) {
            tx.exec_params(
                "INSERT INTO binary_revisions (document_id, fs_path, revision_number, author_id, author_name, storage_path, byte_size, change_summary) "
                "VALUES ($1::uuid, $2, $3, NULLIF($4, '')::uuid, $5, $6, $7, $8);",
                doc_id, clean_path, next_rev, user.user_id, author_name, history_file, static_cast<int64_t>(old_size), change_summary
            );
        } else {
            tx.exec_params(
                "INSERT INTO binary_revisions (fs_path, revision_number, author_id, author_name, storage_path, byte_size, change_summary) "
                "VALUES ($1, $2, NULLIF($3, '')::uuid, $4, $5, $6, $7);",
                clean_path, next_rev, user.user_id, author_name, history_file, static_cast<int64_t>(old_size), change_summary
            );
        }

        // 4. Overwrite active file in storage with new_data
        auto write_res = storage_->write_file(clean_path, new_data, true);
        if (!write_res.has_value()) {
            return std::unexpected(write_res.error());
        }

        // 5. Update documents table
        auto upd_rows = tx.exec_params(
            "UPDATE documents SET updated_at = NOW() WHERE fs_path = $1 "
            "RETURNING id::text, title, COALESCE(owner_user_id::text, ''), "
            "          TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), "
            "          TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');",
            clean_path
        );

        // 6. Delete checkout lock
        tx.exec_params(
            "DELETE FROM document_checkouts WHERE fs_path = $1;",
            clean_path
        );

        tx.commit();

        DocumentRecord rec;
        rec.path = clean_path;
        if (!upd_rows.empty()) {
            rec.id = upd_rows[0][0].as<std::string>();
            rec.title = upd_rows[0][1].as<std::string>();
            rec.owner_user_id = upd_rows[0][2].as<std::string>();
            rec.created_at = upd_rows[0][3].as<std::string>();
            rec.updated_at = upd_rows[0][4].as<std::string>();
        } else {
            rec.id = doc_id;
            rec.title = filename;
            rec.owner_user_id = user.user_id;
        }
        rec.is_bundle = false;
        rec.content = "";
        return rec;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [CHECKIN] checkin_document failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::vector<DocumentCheckout>> DocumentService::list_user_checkouts(
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());

        pqxx::result rows;
        if (user.is_system_admin) {
            rows = tx.exec(
                "SELECT c.id::text, COALESCE(c.document_id::text, ''), c.fs_path, "
                "       c.user_id::text, u.username, COALESCE(u.display_name, u.username), "
                "       TO_CHAR(c.checked_out_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), c.metadata "
                "FROM document_checkouts c "
                "JOIN users u ON c.user_id = u.id "
                "ORDER BY c.checked_out_at DESC;"
            );
        } else {
            rows = tx.exec_params(
                "SELECT c.id::text, COALESCE(c.document_id::text, ''), c.fs_path, "
                "       c.user_id::text, u.username, COALESCE(u.display_name, u.username), "
                "       TO_CHAR(c.checked_out_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), c.metadata "
                "FROM document_checkouts c "
                "JOIN users u ON c.user_id = u.id "
                "WHERE c.user_id = $1::uuid "
                "ORDER BY c.checked_out_at DESC;",
                user.user_id
            );
        }

        std::vector<DocumentCheckout> result;
        result.reserve(rows.size());
        for (const auto& r : rows) {
            DocumentCheckout co;
            co.id = r[0].as<std::string>();
            co.document_id = r[1].as<std::string>();
            co.fs_path = r[2].as<std::string>();
            co.user_id = r[3].as<std::string>();
            co.username = r[4].as<std::string>();
            co.display_name = r[5].as<std::string>();
            co.checked_out_at = r[6].as<std::string>();
            try {
                co.metadata = nlohmann::json::parse(r[7].as<std::string>());
            } catch (...) {
                co.metadata = nlohmann::json::object();
            }
            result.push_back(std::move(co));
        }
        return result;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [CHECKOUT] list_user_checkouts failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::optional<DocumentCheckout>> DocumentService::get_document_checkout(
    const std::string& path
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);

    std::string clean_path = normalize_rel_path(path);
    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT c.id::text, COALESCE(c.document_id::text, ''), c.fs_path, "
            "       c.user_id::text, u.username, COALESCE(u.display_name, u.username), "
            "       TO_CHAR(c.checked_out_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), c.metadata "
            "FROM document_checkouts c "
            "JOIN users u ON c.user_id = u.id "
            "WHERE c.fs_path = $1;",
            clean_path
        );

        if (rows.empty()) {
            return std::nullopt;
        }

        DocumentCheckout co;
        co.id = rows[0][0].as<std::string>();
        co.document_id = rows[0][1].as<std::string>();
        co.fs_path = rows[0][2].as<std::string>();
        co.user_id = rows[0][3].as<std::string>();
        co.username = rows[0][4].as<std::string>();
        co.display_name = rows[0][5].as<std::string>();
        co.checked_out_at = rows[0][6].as<std::string>();
        try {
            co.metadata = nlohmann::json::parse(rows[0][7].as<std::string>());
        } catch (...) {
            co.metadata = nlohmann::json::object();
        }
        return co;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [CHECKOUT] get_document_checkout failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::vector<BinaryRevision>> DocumentService::list_binary_revisions(
    const std::string& path,
    const auth::UserIdentity& user
) {
    if (!db_pool_) return std::unexpected(ErrorCode::DatabaseError);

    std::string clean_path = normalize_rel_path(path);
    auto access_res = check_access(user, "", clean_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT id::text, COALESCE(document_id::text, ''), fs_path, revision_number, "
            "       COALESCE(author_id::text, ''), author_name, storage_path, byte_size, "
            "       TO_CHAR(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), COALESCE(change_summary, ''), metadata "
            "FROM binary_revisions "
            "WHERE fs_path = $1 "
            "ORDER BY revision_number DESC;",
            clean_path
        );

        std::vector<BinaryRevision> result;
        result.reserve(rows.size());
        for (const auto& r : rows) {
            BinaryRevision br;
            br.id = r[0].as<std::string>();
            br.document_id = r[1].as<std::string>();
            br.fs_path = r[2].as<std::string>();
            br.revision_number = r[3].as<int>();
            br.author_id = r[4].as<std::string>();
            br.author_name = r[5].as<std::string>();
            br.storage_path = r[6].as<std::string>();
            br.byte_size = r[7].as<int64_t>();
            br.created_at = r[8].as<std::string>();
            br.change_summary = r[9].as<std::string>();
            try {
                br.metadata = nlohmann::json::parse(r[10].as<std::string>());
            } catch (...) {
                br.metadata = nlohmann::json::object();
            }
            result.push_back(std::move(br));
        }
        return result;
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [REVISION] list_binary_revisions failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

Result<std::string> DocumentService::read_binary_revision_content(
    const std::string& path,
    int revision_number,
    const auth::UserIdentity& user
) {
    if (!storage_ || !db_pool_) return std::unexpected(ErrorCode::DatabaseError);

    std::string clean_path = normalize_rel_path(path);
    auto access_res = check_access(user, "", clean_path);
    if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
        return std::unexpected(ErrorCode::PermissionDenied);
    }

    auto conn_res = db_pool_->acquire();
    if (!conn_res.has_value()) return std::unexpected(conn_res.error());

    try {
        pqxx::read_transaction tx(conn_res->get());
        auto rows = tx.exec_params(
            "SELECT storage_path FROM binary_revisions WHERE fs_path = $1 AND revision_number = $2;",
            clean_path, revision_number
        );
        if (rows.empty()) {
            return std::unexpected(ErrorCode::NotFound);
        }
        std::string storage_path = rows[0][0].as<std::string>();
        return storage_->read_file(storage_path);
    } catch (const std::exception& e) {
        std::cerr << "[ERROR] [REVISION] read_binary_revision_content failed: " << e.what() << "\n";
        return std::unexpected(ErrorCode::DatabaseError);
    }
}

} // namespace cme::document
