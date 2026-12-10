/**
 * @file tikz_renderer.hpp
 * @brief Content-addressed TikZ SVG rendering service with POSIX disk cache,
 *        single-flight deduplication, error caching, and sidecar HTTP client.
 */

#pragma once

#include "cme/config/config.hpp"
#include <nlohmann/json.hpp>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>

namespace cme::renderer {

/**
 * @struct TikzRenderResult
 * @brief Result returned by TikzRenderer::render().
 */
struct TikzRenderResult {
    bool ok{false};
    int http_status{200};
    std::string hash;
    std::string svg;
    bool cached{false};
    std::string error;
    std::string details;
};

/**
 * @class TikzRenderer
 * @brief Coordinates TikZ diagram compilation via the external renderer sidecar
 *        with durable content-addressed POSIX SVG caching and LRU eviction.
 */
class TikzRenderer {
public:
    static constexpr std::string_view kRendererVersion = "v1";

    TikzRenderer(config::TikzConfig config, std::filesystem::path cache_dir);

    [[nodiscard]] bool is_enabled() const noexcept { return config_.enabled; }
    [[nodiscard]] const config::TikzConfig& config() const noexcept { return config_; }
    [[nodiscard]] const std::filesystem::path& cache_dir() const noexcept { return cache_dir_; }

    /**
     * @brief Normalizes TikZ source (trims whitespace, converts CRLF->LF) and computes
     *        a deterministic versioned SHA-256 hex digest.
     */
    [[nodiscard]] static std::string compute_hash(std::string_view source);

    /**
     * @brief Validates that a string is a 64-character lowercase hex SHA-256 digest.
     */
    [[nodiscard]] static bool is_valid_hash(std::string_view hash) noexcept;

    /**
     * @brief Looks up a pre-rendered SVG in the local POSIX disk cache.
     *        Touches mtime (throttled) on hit to maintain LRU ordering.
     */
    [[nodiscard]] std::optional<std::string> get_cached_svg(std::string_view hash);

    /**
     * @brief Renders TikZ source to SVG using cache -> error cache -> single-flight -> sidecar.
     */
    [[nodiscard]] TikzRenderResult render(std::string_view source);

    /**
     * @brief Probes sidecar health and summarizes cache stats for /api/v1/health.
     */
    [[nodiscard]] nlohmann::json check_health() const;

    /**
     * @brief Enforces max_cache_mb LRU budget on the POSIX cache directory.
     */
    void enforce_cache_limit();

private:
    struct InFlightState {
        std::mutex mutex;
        std::condition_variable cv;
        bool done{false};
        TikzRenderResult result;
    };

    struct CachedError {
        int http_status{422};
        std::string error;
        std::string details;
        std::chrono::steady_clock::time_point expires_at;
    };

    [[nodiscard]] std::filesystem::path cache_path_for_hash(std::string_view hash) const;
    bool write_cache_atomic(std::string_view hash, std::string_view svg_content);
    [[nodiscard]] TikzRenderResult call_sidecar_render(std::string_view normalized_source, const std::string& hash) const;
    void maybe_enforce_cache_limit();

    config::TikzConfig config_;
    std::filesystem::path cache_dir_;

    mutable std::mutex in_flight_mutex_;
    std::unordered_map<std::string, std::shared_ptr<InFlightState>> in_flight_;

    mutable std::mutex error_cache_mutex_;
    std::unordered_map<std::string, CachedError> error_cache_;

    mutable std::mutex eviction_mutex_;
    std::chrono::steady_clock::time_point last_eviction_check_{};
    size_t writes_since_eviction_{0};
};

} // namespace cme::renderer
