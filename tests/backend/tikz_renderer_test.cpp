#include "cme/renderer/tikz_renderer.hpp"
#include "cme/renderer/markdown_renderer.hpp"

#include <atomic>
#include <cassert>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <iostream>
#include <string>
#include <thread>
#include <vector>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

namespace {

class MockTikzSidecar {
public:
    MockTikzSidecar() {
        listen_fd_ = ::socket(AF_INET, SOCK_STREAM, 0);
        assert(listen_fd_ >= 0);

        int opt = 1;
        ::setsockopt(listen_fd_, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = 0; // ephemeral port

        int rc = ::bind(listen_fd_, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));
        assert(rc == 0);

        socklen_t len = sizeof(addr);
        rc = ::getsockname(listen_fd_, reinterpret_cast<sockaddr*>(&addr), &len);
        assert(rc == 0);
        port_ = ntohs(addr.sin_port);

        rc = ::listen(listen_fd_, 16);
        assert(rc == 0);

        thread_ = std::thread([this]() { serve_loop(); });
    }

    ~MockTikzSidecar() {
        stop_ = true;
        ::shutdown(listen_fd_, SHUT_RDWR);
        ::close(listen_fd_);
        if (thread_.joinable()) {
            thread_.join();
        }
    }

    [[nodiscard]] std::string url() const {
        return "http://127.0.0.1:" + std::to_string(port_);
    }

    std::atomic<int> render_calls{0};
    std::atomic<int> health_calls{0};
    std::atomic<int> artificial_delay_ms{0};

private:
    void serve_loop() {
        while (!stop_) {
            int client = ::accept(listen_fd_, nullptr, nullptr);
            if (client < 0) {
                if (stop_) break;
                continue;
            }
            handle_client(client);
            ::close(client);
        }
    }

    void handle_client(int fd) {
        std::string req;
        char buf[4096];
        size_t content_length = 0;
        size_t header_end = std::string::npos;

        while (true) {
            ssize_t n = ::recv(fd, buf, sizeof(buf), 0);
            if (n <= 0) break;
            req.append(buf, static_cast<size_t>(n));
            if (header_end == std::string::npos) {
                header_end = req.find("\r\n\r\n");
                if (header_end != std::string::npos) {
                    auto cl_pos = req.find("Content-Length:");
                    if (cl_pos != std::string::npos && cl_pos < header_end) {
                        auto line_end = req.find("\r\n", cl_pos);
                        std::string val = req.substr(cl_pos + 15, line_end - (cl_pos + 15));
                        content_length = std::stoul(val);
                    }
                }
            }
            if (header_end != std::string::npos && req.size() >= header_end + 4 + content_length) {
                break;
            }
        }

        if (req.starts_with("GET /health")) {
            health_calls.fetch_add(1);
            std::string body = R"({"status":"ok","version":"v1","engine":"mock"})";
            std::string resp =
                "HTTP/1.1 200 OK\r\n"
                "Content-Type: application/json\r\n"
                "Content-Length: " + std::to_string(body.size()) + "\r\n"
                "Connection: close\r\n\r\n" + body;
            ::send(fd, resp.data(), resp.size(), 0);
            return;
        }

        if (req.starts_with("POST /render")) {
            render_calls.fetch_add(1);
            int delay = artificial_delay_ms.load();
            if (delay > 0) {
                std::this_thread::sleep_for(std::chrono::milliseconds(delay));
            }
            std::string body = (header_end != std::string::npos) ? req.substr(header_end + 4) : "";
            if (body.find("SYNTAX_ERROR") != std::string::npos) {
                std::string err_body = R"({"error":"Undefined control sequence.","details":"line 1 \\badcmd"})";
                std::string resp =
                    "HTTP/1.1 422 Unprocessable Entity\r\n"
                    "Content-Type: application/json\r\n"
                    "Content-Length: " + std::to_string(err_body.size()) + "\r\n"
                    "Connection: close\r\n\r\n" + err_body;
                ::send(fd, resp.data(), resp.size(), 0);
                return;
            }
            std::string svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 20 20\"><circle cx=\"10\" cy=\"10\" r=\"8\"/></svg>";
            std::string resp =
                "HTTP/1.1 200 OK\r\n"
                "Content-Type: image/svg+xml\r\n"
                "Content-Length: " + std::to_string(svg.size()) + "\r\n"
                "Connection: close\r\n\r\n" + svg;
            ::send(fd, resp.data(), resp.size(), 0);
            return;
        }
    }

    int listen_fd_{-1};
    uint16_t port_{0};
    std::atomic<bool> stop_{false};
    std::thread thread_;
};

} // namespace

int main() {
    using namespace cme::renderer;

    std::cout << "=== Running TikzRenderer & MarkdownRenderer TikZ Tests ===\n";

    // 1. Hash normalization and validation
    {
        auto h1 = TikzRenderer::compute_hash("  \\begin{tikzpicture}\r\n\\draw (0,0)--(1,1);\r\n\\end{tikzpicture}  \n");
        auto h2 = TikzRenderer::compute_hash("\\begin{tikzpicture}\n\\draw (0,0)--(1,1);\n\\end{tikzpicture}");
        assert(h1 == h2);
        assert(TikzRenderer::is_valid_hash(h1));
        assert(!TikzRenderer::is_valid_hash("not-a-hash"));
        assert(!TikzRenderer::is_valid_hash(std::string(64, 'Z')));
        std::cout << "[PASS] Deterministic hash normalization and validation\n";
    }

    auto temp_cache = std::filesystem::temp_directory_path() / "cme_tikz_test_cache";
    std::filesystem::remove_all(temp_cache);

    // 2. Disabled renderer returns 503
    {
        cme::config::TikzConfig cfg;
        cfg.enabled = false;
        TikzRenderer disabled_renderer(cfg, temp_cache);
        auto res = disabled_renderer.render("\\draw (0,0)--(1,1);");
        assert(!res.ok);
        assert(res.http_status == 503);
        auto health = disabled_renderer.check_health();
        assert(health["enabled"] == false);
        assert(health["status"] == "disabled");
        std::cout << "[PASS] Disabled mode returns 503 and disabled health\n";
    }

    // 3. Sidecar rendering, POSIX cache hit, single-flight dedup, error caching, and SSR HTML embedding
    {
        MockTikzSidecar sidecar;
        cme::config::TikzConfig cfg;
        cfg.enabled = true;
        cfg.renderer_url = sidecar.url();
        cfg.timeout_seconds = 5;
        cfg.max_cache_mb = 16;
        cfg.max_source_bytes = 256;
        cfg.error_cache_ttl_seconds = 30;

        TikzRenderer renderer(cfg, temp_cache);

        // Input validation
        assert(renderer.render("   ").http_status == 400);
        assert(renderer.render(std::string(300, 'a')).http_status == 413);

        // First render -> sidecar miss -> cached to disk
        const std::string src1 = "\\usetikzlibrary{arrows.meta}\n\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}";
        auto r1 = renderer.render(src1);
        assert(r1.ok);
        assert(!r1.cached);
        assert(r1.svg.find("<svg") != std::string::npos);
        assert(sidecar.render_calls.load() == 1);

        // Second render -> disk cache hit (no sidecar call!)
        auto r2 = renderer.render(src1);
        assert(r2.ok);
        assert(r2.cached);
        assert(r2.hash == r1.hash);
        assert(r2.svg == r1.svg);
        assert(sidecar.render_calls.load() == 1);
        std::cout << "[PASS] Cache miss compiles once and subsequent requests hit POSIX disk cache\n";

        // Single-flight deduplication across 5 concurrent threads for a brand new diagram
        sidecar.artificial_delay_ms = 120;
        const std::string src_concurrent = "\\begin{tikzpicture}\\node {Concurrent};\\end{tikzpicture}";
        std::vector<std::thread> workers;
        std::vector<TikzRenderResult> results(5);
        for (size_t i = 0; i < 5; ++i) {
            workers.emplace_back([&, i]() {
                results[i] = renderer.render(src_concurrent);
            });
        }
        for (auto& w : workers) w.join();
        sidecar.artificial_delay_ms = 0;

        for (size_t i = 0; i < 5; ++i) {
            assert(results[i].ok);
            assert(results[i].svg.find("<svg") != std::string::npos);
        }
        assert(sidecar.render_calls.load() == 2); // Only 1 extra call for all 5 threads!
        std::cout << "[PASS] Single-flight deduplication coalesced 5 concurrent requests into 1 compile\n";

        // 422 Error caching
        auto err1 = renderer.render("SYNTAX_ERROR");
        assert(!err1.ok);
        assert(err1.http_status == 422);
        assert(err1.error == "Undefined control sequence.");
        assert(sidecar.render_calls.load() == 3);

        auto err2 = renderer.render("SYNTAX_ERROR");
        assert(!err2.ok);
        assert(err2.http_status == 422);
        assert(sidecar.render_calls.load() == 3); // Served from error cache!
        std::cout << "[PASS] 422 compilation errors cached in memory without hammering sidecar\n";

        // Health probe
        auto health = renderer.check_health();
        assert(health["enabled"] == true);
        assert(health["status"] == "ok");
        assert(health["cache_entries"].get<uint64_t>() == 2);
        assert(sidecar.health_calls.load() == 1);
        std::cout << "[PASS] Health probe reports sidecar ok and accurate cache counts\n";

        // MarkdownRenderer SSR HTML export integration
        std::string md =
            "# Diagram Test\n\n"
            "```tikz\n" + src1 + "\n```\n\n"
            "```tikz theme=paper\n" + src1 + "\n```\n\n"
            "```tikz\n\\draw (9,9)--(8,8);\n```\n";
        RenderOptions opts;
        opts.standalone = true;
        opts.title = "TikZ Export";
        opts.tikz_svg_resolver = [&renderer](std::string_view src) -> std::optional<std::string> {
            return renderer.get_cached_svg(TikzRenderer::compute_hash(src));
        };
        std::string html = MarkdownRenderer::render_to_html(md, opts);
        assert(html.find("cme-tikz-diagram cme-tikz-invert") != std::string::npos);
        assert(html.find("cme-tikz-diagram cme-tikz-paper") != std::string::npos);
        assert(html.find("<circle cx=\"10\" cy=\"10\" r=\"8\"/>") != std::string::npos);
        assert(html.find("cme-tikz-fallback") != std::string::npos);
        std::cout << "[PASS] MarkdownRenderer embeds cached SVGs with theme classes and graceful fallback\n";
    }

    std::filesystem::remove_all(temp_cache);
    std::cout << "=== All TikZ Backend Tests PASSED ===\n";
    return 0;
}
