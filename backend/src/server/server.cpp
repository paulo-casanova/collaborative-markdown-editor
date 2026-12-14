#include "cme/server/server.hpp"
#include "cme/common.hpp"
#include "cme/version.hpp"
#include "cme/auth/crypto_utils.hpp"
#include "cme/renderer/markdown_renderer.hpp"
#include "cme/collab/collab_socket_data.hpp"
#include "cme/collab/document_room.hpp"
#include <uWebSockets/App.h>
#include <libusockets.h>
#include <iostream>
#include <fstream>
#include <filesystem>
#include <chrono>
#include <cctype>
#include <vector>
#include <span>
#include <utility>
#include <future>

namespace cme::server {

namespace {

std::string url_decode(std::string_view in) {
    std::string out;
    out.reserve(in.size());
    for (size_t i = 0; i < in.size(); ++i) {
        if (in[i] == '%' && i + 2 < in.size()) {
            auto hex_val = [](int c) -> int {
                if (c >= '0' && c <= '9') return c - '0';
                if (c >= 'a' && c <= 'f') return c - 'a' + 10;
                if (c >= 'A' && c <= 'F') return c - 'A' + 10;
                return -1;
            };
            int h = hex_val(in[i + 1]);
            int l = hex_val(in[i + 2]);
            if (h >= 0 && l >= 0) {
                out.push_back(static_cast<char>((h << 4) | l));
                i += 2;
                continue;
            }
        }
        out.push_back(in[i]);
    }
    return out;
}

std::string_view get_mime_type(const std::filesystem::path& path) {
    auto ext = path.extension().string();
    if (ext == ".html" || ext == ".htm") return "text/html; charset=utf-8";
    if (ext == ".js" || ext == ".mjs") return "application/javascript; charset=utf-8";
    if (ext == ".css") return "text/css; charset=utf-8";
    if (ext == ".json") return "application/json";
    if (ext == ".png") return "image/png";
    if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
    if (ext == ".gif") return "image/gif";
    if (ext == ".webp") return "image/webp";
    if (ext == ".svg") return "image/svg+xml";
    if (ext == ".ico") return "image/x-icon";
    if (ext == ".woff") return "font/woff";
    if (ext == ".woff2") return "font/woff2";
    if (ext == ".ttf") return "font/ttf";
    if (ext == ".otf") return "font/otf";
    if (ext == ".eot") return "application/vnd.ms-fontobject";
    if (ext == ".wasm") return "application/wasm";
    if (ext == ".map") return "application/json";
    if (ext == ".txt") return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

} // namespace

Server::Server(config::AppConfig config)
    : config_(std::move(config)) {
    persistence_config_.flush_failure_grace_period =
        std::chrono::seconds(std::max(0, config_.storage.flush_failure_grace_seconds));
}

Server::~Server() {
    stop();
}

void Server::audit_change(
    std::string_view user_agent,
    std::string_view action,
    std::string_view path,
    std::string_view result,
    const std::optional<auth::UserIdentity>& user,
    std::optional<std::string> document_id,
    nlohmann::json details
) {
    if (!audit_service_) return;
    audit::AuditEvent ev{
        .user_id = user ? std::optional<std::string>(user->user_id) : std::nullopt,
        .username = user ? std::optional<std::string>(user->username) : std::nullopt,
        .user_agent = std::string(user_agent),
        .action = std::string(action),
        .document_id = std::move(document_id),
        .path = std::string(path),
        .result = std::string(result),
        .details = std::move(details)
    };
    audit_service_->record(ev);
}

nlohmann::json Server::get_health_status() {
    auto now = std::chrono::system_clock::now();
    int64_t uptime = std::chrono::duration_cast<std::chrono::seconds>(now - start_time_).count();

    nlohmann::json health;
    health["version"] = CME_VERSION_STRING;
    health["uptime_seconds"] = uptime;
    health["authn_provider"] = config_.authn.provider;
    health["active_collab_rooms"] = room_manager_ ? room_manager_->active_room_count() : 0;

    bool critical_unhealthy = false;
    bool degraded = false;

    // Database health & latency check
    nlohmann::json db_status;
    if (db_pool_) {
        auto t0 = std::chrono::steady_clock::now();
        auto conn_res = db_pool_->acquire();
        if (conn_res.has_value()) {
            try {
                pqxx::work tx(conn_res->get());
                tx.exec("SELECT 1;");
                auto t1 = std::chrono::steady_clock::now();
                double latency = std::chrono::duration<double, std::milli>(t1 - t0).count();
                db_status["status"] = "connected";
                db_status["latency_ms"] = latency;
            } catch (const std::exception& e) {
                db_status["status"] = "error";
                db_status["error"] = e.what();
                critical_unhealthy = true;
            }
        } else {
            db_status["status"] = "unavailable";
            critical_unhealthy = true;
        }
    } else {
        db_status["status"] = "disconnected";
        critical_unhealthy = true;
    }
    health["database"] = db_status;

    if (lease_manager_) {
        health["instance_lease"] = {
            {"held", lease_manager_->is_held()},
            {"holder_id", lease_manager_->holder_id()},
            {"lease_name", lease_manager_->lease_name()}
        };
    }

    // Storage health & capacity check
    nlohmann::json storage_status;
    if (storage_) {
        auto health_res = storage_->check_health();
        if (health_res.has_value()) {
            storage_status["status"] = health_res->status;
            storage_status["backend"] = health_res->backend_type;
            if (health_res->free_bytes.has_value()) {
                storage_status["free_bytes"] = *health_res->free_bytes;
            }
            if (health_res->total_bytes.has_value()) {
                storage_status["total_bytes"] = *health_res->total_bytes;
            }
            if (!health_res->message.empty()) {
                storage_status["message"] = health_res->message;
            }
            if (health_res->status == "error" || health_res->status == "unconfigured") {
                critical_unhealthy = true;
            } else if (health_res->status == "degraded") {
                degraded = true;
            }
        } else {
            storage_status["status"] = "error";
            storage_status["error"] = to_string(health_res.error());
            critical_unhealthy = true;
        }
    } else {
        storage_status["status"] = "unconfigured";
        critical_unhealthy = true;
    }
    health["storage"] = storage_status;

    // Persistence subsystem metrics (Step 3.3)
    nlohmann::json persistence_status;
    if (persistence_worker_) {
        persistence_status["status"] = persistence_worker_->is_running() ? "running" : "stopped";
        persistence_status["total_flushes"] = persistence_worker_->total_flushes();
        persistence_status["total_snapshots"] = persistence_worker_->total_snapshots();
        persistence_status["total_evictions"] = persistence_worker_->total_evictions();
        auto failed_rooms = persistence_worker_->failed_flush_rooms();
        auto grace_period = persistence_worker_->config().flush_failure_grace_period;
        if (grace_period.count() < 0) {
            grace_period = std::chrono::milliseconds(0);
        }
        persistence_status["dirty_rooms_failed_flush"] = failed_rooms;
        persistence_status["flush_failure_grace_seconds"] =
            std::chrono::duration_cast<std::chrono::seconds>(grace_period).count();
        if (!failed_rooms.empty()) {
            auto oldest_age = persistence_worker_->oldest_failed_flush_age()
                .value_or(std::chrono::milliseconds(0));
            bool grace_exceeded = (oldest_age >= grace_period);
            persistence_status["oldest_failed_flush_seconds"] =
                std::chrono::duration_cast<std::chrono::seconds>(oldest_age).count();
            persistence_status["flush_failure_grace_exceeded"] = grace_exceeded;
            if (grace_exceeded) {
                critical_unhealthy = true;
            } else {
                degraded = true;
            }
        } else {
            persistence_status["oldest_failed_flush_seconds"] = 0;
            persistence_status["flush_failure_grace_exceeded"] = false;
        }
    } else {
        persistence_status["status"] = "unconfigured";
    }
    health["persistence"] = persistence_status;
    health["backup_barrier_active"] = is_backup_barrier_active();

    if (tikz_renderer_) {
        nlohmann::json tikz_status = tikz_renderer_->check_health();
        if (tikz_status.value("enabled", false)) {
            std::string ts = tikz_status.value("status", "unavailable");
            if (ts != "ok") {
                degraded = true;
            }
        }
        health["tikz"] = tikz_status;
    } else {
        health["tikz"] = {{"enabled", false}, {"status", "disabled"}};
    }

    if (critical_unhealthy) {
        health["status"] = "unhealthy";
    } else if (degraded) {
        health["status"] = "degraded";
    } else {
        health["status"] = "healthy";
    }

    return health;
}

size_t Server::prepare_backup() {
    backup_barrier_active_.store(true);
    size_t flushed = 0;
    if (persistence_worker_) {
        flushed = persistence_worker_->flush_all_dirty();
    }
    std::cout << "[INFO] Backup coordination barrier activated. Flushed " << flushed << " dirty rooms to disk.\n";
    return flushed;
}

void Server::release_backup() {
    backup_barrier_active_.store(false);

    std::vector<QueuedBarrierUpdate> pending;
    {
        std::lock_guard lock(barrier_queue_mutex_);
        pending = std::move(barrier_update_queue_);
        barrier_update_queue_.clear();
    }

    if (!pending.empty()) {
        std::cout << "[INFO] Draining " << pending.size() << " queued collaborative updates after barrier release.\n";
        for (const auto& item : pending) {
            if (!room_manager_) continue;
            auto room = room_manager_->get_room(item.document_id);
            if (!room) continue;

            std::span<const uint8_t> update_data(
                reinterpret_cast<const uint8_t*>(item.update_data.data()),
                item.update_data.size()
            );
            auto apply_res = room->apply_client_update(update_data);
            if (apply_res.has_value()) {
                std::string broadcast_msg;
                broadcast_msg.reserve(2 + item.update_data.size());
                broadcast_msg.push_back('\x00');
                broadcast_msg.push_back('\x03'); // SyncUpdate
                broadcast_msg.append(item.update_data);
                broadcast_to_room(item.document_id, broadcast_msg, true);
            }
        }
    }

    std::cout << "[INFO] Backup coordination barrier released. Normal write mutations resumed.\n";
}

Result<std::optional<auth::UserIdentity>> Server::authenticate_request(
    std::string_view auth_header,
    std::string_view cookie_header,
    std::string_view remote_user_header,
    std::string_view remote_email_header,
    std::function<std::string(std::string_view)> header_lookup
) {
    // 1. Session token in Authorization: Bearer <token>
    if (auto token = auth::extract_bearer_token(auth_header)) {
        if (session_manager_) {
            auto val_res = session_manager_->validate_token(*token);
            if (val_res.has_value() && val_res.value().has_value()) {
                return val_res;
            }
        }
    }

    // 2. Session cookie in Cookie: cme_session=<token>
    if (auto cookie = auth::extract_cookie_token(cookie_header, "cme_session")) {
        if (session_manager_) {
            auto val_res = session_manager_->validate_token(*cookie);
            if (val_res.has_value() && val_res.value().has_value()) {
                return val_res;
            }
        }
    }

    // 3. Delegated authentication via reverse-proxy header
    if (!remote_user_header.empty()) {
        if (delegated_provider_) {
            return delegated_provider_->authenticate(
                std::string(remote_user_header),
                std::string(remote_email_header),
                std::move(header_lookup)
            );
        }
    }

    return std::nullopt;
}

Result<db::AccessLevel> Server::evaluate_access(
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

Result<void> Server::start() {
    start_time_ = std::chrono::system_clock::now();
    is_running_ = true;

    // 1. Initialize Storage Backend (pluggable from config)
    auto storage_res = storage::create_storage_backend(config_.storage);
    if (!storage_res.has_value()) {
        std::cerr << "[ERROR] Failed to initialize storage backend ('" << config_.storage.backend
                  << "'): " << to_string(storage_res.error()) << "\n";
        return std::unexpected(storage_res.error());
    }
    storage_ = *storage_res;
    std::cout << "[INFO] Storage backend ('" << config_.storage.backend << "') initialized.\n";
    if (!config_.storage.mounts.empty()) {
        std::cout << "[INFO] Configured " << config_.storage.mounts.size() << " storage mount(s):\n";
        for (const auto& m : config_.storage.mounts) {
            std::cout << "  - Prefix: '" << m.prefix << "' -> Host Path: " << m.path << "\n";
        }
    }

    // 2. Initialize Database Connection Pool
    try {
        db_pool_ = db::ConnectionPool::create(
            config_.database.url,
            config_.database.pool_size
        );
        std::cout << "[INFO] PostgreSQL connection pool initialized ("
                  << config_.database.pool_size << " connections).\n";
    } catch (const std::exception& e) {
        std::cerr << "[WARN] Could not connect to database on startup: " << e.what()
                  << " (server will start in degraded mode)\n";
    }

    // 2.0 Initialize Audit Service
    audit_service_ = std::make_shared<audit::AuditService>(db_pool_);

    // 2.1 Enforce Single-Instance Lease (Issue #8 & Standby Wait)
    if (config_.database.lease_enabled && db_pool_) {
        lease_manager_ = std::make_shared<db::InstanceLeaseManager>(
            db_pool_,
            config_.database.lease_name,
            config_.database.lease_ttl_seconds,
            config_.database.lease_renew_interval_seconds
        );

        Result<bool> lease_res;
        if (config_.database.lease_wait) {
            lease_res = lease_manager_->acquire_or_wait(
                config_.database.lease_retry_interval_seconds,
                config_.database.lease_acquire_timeout_seconds,
                [this]() { return !is_running_.load(); }
            );
        } else {
            lease_res = lease_manager_->acquire();
        }

        if (!lease_res.has_value() || !lease_res.value()) {
            if (!is_running_) {
                std::cout << "[INFO] Server startup cancelled before lease was acquired.\n";
                return {};
            }
            std::cerr << "[FATAL] Failed to acquire instance lease: another CME instance is currently running.\n";
            return std::unexpected(ErrorCode::PermissionDenied);
        }

        lease_manager_->start_heartbeat([this]() {
            std::cerr << "[FATAL] Lost instance lease! Shutting down server to prevent split-brain.\n";
            this->stop();
        });
    }

    // 3. Initialize AuthN & AuthZ Subsystems
    admin_provider_ = auth::create_admin_provider(config_.authz);
    session_manager_ = std::make_shared<auth::SessionManager>(db_pool_, admin_provider_);
    delegated_provider_ = std::make_shared<auth::DelegatedAuthProvider>(
        db_pool_,
        admin_provider_,
        config_.authn.delegated_header,
        config_.authn.delegated_email_header,
        config_.authn.get_effective_required_headers()
    );
    challenge_provider_ = std::make_shared<auth::ChallengeAuthProvider>(db_pool_, admin_provider_);

    // 4. Initialize Document Management Service
    document_service_ = std::make_shared<document::DocumentService>(db_pool_, storage_);
    document_service_->start_link_index_warmup();

    // 5. Initialize Admin Management Services (Step 2.5)
    user_service_ = std::make_shared<admin::UserService>(db_pool_);
    team_service_ = std::make_shared<admin::TeamService>(db_pool_);

    // 6. Initialize Collaborative Room Coordinator (Step 3.1)
    room_manager_ = std::make_shared<collab::RoomManager>();

    // 7. Initialize Persistence Worker (Step 3.3)
    persistence_worker_ = std::make_shared<collab::PersistenceWorker>(
        room_manager_,
        storage_,
        db_pool_,
        persistence_config_
    );
    persistence_worker_->set_paused_predicate([this]() {
        return is_backup_barrier_active();
    });
    persistence_worker_->start();

    // 8. Initialize Review Engine Service (Step 3.4)
    review_service_ = std::make_shared<review::ReviewService>(db_pool_, document_service_);

    // 8.5 Initialize Snippet Fetcher & TikZ Renderer
    snippet_fetcher_ = std::make_shared<snippet::SnippetFetcher>(config_.snippets);
    {
        std::filesystem::path tikz_cache_dir = std::filesystem::path(config_.storage.root_path) / "cache" / "tikz";
        tikz_renderer_ = std::make_shared<renderer::TikzRenderer>(config_.tikz, tikz_cache_dir);
        size_t tikz_threads = std::max<size_t>(2, config_.tikz.max_concurrent_renders + 2);
        tikz_thread_pool_ = std::make_unique<ThreadPool>(tikz_threads);
        if (config_.tikz.enabled) {
            std::cout << "[INFO] TikZ renderer enabled (url=" << config_.tikz.renderer_url
                      << ", cache=" << tikz_cache_dir.string()
                      << ", max_cache_mb=" << config_.tikz.max_cache_mb << ")\n";
        }
    }

    // 8.6 Initialize Dialog & Agent Service
    dialog_service_ = std::make_shared<dialog::DialogService>(db_pool_);
    agent_manager_ = std::make_shared<dialog::AgentManager>();
    search_thread_pool_ = std::make_unique<ThreadPool>(std::max(1, config_.server.worker_threads));

    // 9. Configure uWebSockets App
    uWS::App app;
    uws_loop_ = uWS::Loop::get();
    uws_app_ = &app;
    loop_thread_id_ = std::this_thread::get_id();

    agent_manager_->set_publish_to_agent_fn([this](const std::string& user_id, const std::string& message) {
        if (!uws_app_ || !uws_loop_) return;
        auto* loop = static_cast<uWS::Loop*>(uws_loop_);
        auto* app = static_cast<uWS::App*>(uws_app_);
        std::string topic = "agent:" + user_id;
        loop->defer([app, topic = std::move(topic), msg = message]() {
            app->publish(topic, msg, uWS::OpCode::TEXT);
        });
    });

    agent_manager_->set_publish_to_dialog_fn([this](const std::string& dialog_id, const std::string& message) {
        if (!uws_app_ || !uws_loop_) return;
        auto* loop = static_cast<uWS::Loop*>(uws_loop_);
        auto* app = static_cast<uWS::App*>(uws_app_);
        std::string topic = "dialog:" + dialog_id;
        loop->defer([app, topic = std::move(topic), msg = message]() {
            app->publish(topic, msg, uWS::OpCode::TEXT);
        });
    });

    agent_manager_->set_publish_to_user_fn([this](const std::string& user_id, const std::string& message) {
        if (!uws_app_ || !uws_loop_) return;
        auto* loop = static_cast<uWS::Loop*>(uws_loop_);
        auto* app = static_cast<uWS::App*>(uws_app_);
        std::string topic = "user:" + user_id;
        loop->defer([app, topic = std::move(topic), msg = message]() {
            app->publish(topic, msg, uWS::OpCode::TEXT);
        });
    });

    // CORS Preflight handler
    app.options("/*", [this](auto *res, auto *req) {
        std::string origin = std::string(req->getHeader("origin"));
        res->writeStatus("204 No Content");
        write_cors_headers(res, origin);
        res->end();
    });

    auto check_barrier = [this](auto* res) -> bool {
        if (is_backup_barrier_active()) {
            send_json(res, "503 Service Unavailable", {
                {"error", "Backup in progress"},
                {"retry_after", 2}
            }, {{"Retry-After", "2"}});
            return true;
        }
        return false;
    };

    // GET /api/v1/health
    app.get("/api/v1/health", [this](auto *res, auto *req) {
        (void)req;
        nlohmann::json health = get_health_status();
        std::string_view status = (health["status"] == "unhealthy")
            ? "503 Service Unavailable"
            : "200 OK";
        send_json(res, status, health);
    });

    // POST /api/v1/auth/login
    app.post("/api/v1/auth/login", [this](auto *res, auto *req) {
        std::string ip = std::string(res->getRemoteAddressAsText());
        std::string user_agent = std::string(req->getHeader("user-agent"));

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);

        res->onAborted([aborted]() {
            *aborted = true;
        });

        res->onData([this, res, body, aborted, ip, user_agent](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) {
                return;
            }

            std::string username;
            std::string password;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("username") && json["username"].is_string()) {
                    username = json["username"].get<std::string>();
                }
                if (json.contains("password") && json["password"].is_string()) {
                    password = json["password"].get<std::string>();
                }
            } catch (...) {}

            if (username.empty() || password.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Username and password required"}});
                return;
            }

            auto auth_res = challenge_provider_->authenticate_credentials(username, password);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Invalid credentials"}});
                return;
            }

            auto user = *auth_res.value();
            auto sess_res = session_manager_->create_session(
                user.user_id,
                config_.authn.session_ttl_hours,
                ip,
                user_agent,
                "Web Session"
            );

            if (!sess_res.has_value()) {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to create session"}});
                return;
            }

            auto session = sess_res.value();
            int max_age_seconds = config_.authn.session_ttl_hours * 3600;
            std::string cookie_val = "cme_session=" + session.raw_token +
                "; Path=/; Max-Age=" + std::to_string(max_age_seconds) +
                "; HttpOnly; SameSite=Lax";

            std::vector<std::string> effective_team_names;
            std::vector<std::string> effective_team_ids;
            if (db_pool_) {
                auto conn_res = db_pool_->acquire();
                if (conn_res.has_value()) {
                    auto names_res = db::PermissionEngine::get_effective_team_names(conn_res->get(), user.user_id);
                    if (names_res.has_value()) {
                        effective_team_names = names_res.value();
                    }
                    auto ids_res = db::PermissionEngine::get_effective_teams(conn_res->get(), user.user_id);
                    if (ids_res.has_value()) {
                        effective_team_ids = ids_res.value();
                    }
                }
            }

            nlohmann::json resp;
            resp["token"] = session.raw_token;
            resp["expires_at"] = session.expires_at;
            resp["user"] = user.to_json();
            resp["effective_teams"] = effective_team_names;
            resp["effective_team_ids"] = effective_team_ids;
            resp["user"]["effective_teams"] = effective_team_names;
            resp["user"]["effective_team_ids"] = effective_team_ids;

            send_json(res, "200 OK", resp, {{"Set-Cookie", cookie_val}});
        });
    });

    // POST /api/v1/auth/logout
    app.post("/api/v1/auth/logout", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));

        auto token = auth::extract_bearer_token(auth_hdr);
        if (!token) {
            token = auth::extract_cookie_token(cookie_hdr, "cme_session");
        }

        if (token && session_manager_) {
            session_manager_->revoke_session(*token);
        }

        send_json(res, "200 OK", {{"status", "logged_out"}}, {
            {"Set-Cookie", "cme_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax"}
        });
    });

    // GET /api/v1/auth/me
    app.get("/api/v1/auth/me", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));

        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {
                {"error", "Unauthorized"},
                {"message", "Authentication required"},
                {"authn_provider", config_.authn.provider}
            });
            return;
        }

        auto user = *auth_res.value();
        std::vector<std::string> effective_team_names;
        std::vector<std::string> effective_team_ids;
        if (db_pool_) {
            auto conn_res = db_pool_->acquire();
            if (conn_res.has_value()) {
                auto names_res = db::PermissionEngine::get_effective_team_names(conn_res->get(), user.user_id);
                if (names_res.has_value()) {
                    effective_team_names = names_res.value();
                }
                auto ids_res = db::PermissionEngine::get_effective_teams(conn_res->get(), user.user_id);
                if (ids_res.has_value()) {
                    effective_team_ids = ids_res.value();
                }
            }
        }

        nlohmann::json resp = user.to_json();
        resp["user"] = user.to_json();
        resp["effective_teams"] = effective_team_names;
        resp["effective_team_ids"] = effective_team_ids;
        resp["authn_provider"] = config_.authn.provider;
        resp["can_change_password"] = (config_.authn.provider == "challenge");
        resp["user"]["authn_provider"] = config_.authn.provider;
        resp["user"]["can_change_password"] = (config_.authn.provider == "challenge");
        resp["user"]["effective_teams"] = effective_team_names;
        resp["user"]["effective_team_ids"] = effective_team_ids;

        send_json(res, "200 OK", resp);
    });

    // POST /api/v1/auth/tokens
    app.post("/api/v1/auth/tokens", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));

        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        std::string ip = std::string(res->getRemoteAddressAsText());
        std::string user_agent = std::string(req->getHeader("user-agent"));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);

        res->onAborted([aborted]() {
            *aborted = true;
        });

        res->onData([this, res, body, aborted, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, ip, user_agent, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) {
                return;
            }

            std::optional<auth::UserIdentity> user;
            int ttl_hours = config_.authn.session_ttl_hours;
            std::string token_name = "Personal Access Token";

            // 1. Try body credentials
            if (!body->empty()) {
                try {
                    auto json = nlohmann::json::parse(*body);
                    if (json.contains("ttl_hours") && json["ttl_hours"].is_number_integer()) {
                        ttl_hours = json["ttl_hours"].get<int>();
                    }
                    if (json.contains("name") && json["name"].is_string() && !json["name"].get<std::string>().empty()) {
                        token_name = json["name"].get<std::string>();
                    } else if (json.contains("description") && json["description"].is_string() && !json["description"].get<std::string>().empty()) {
                        token_name = json["description"].get<std::string>();
                    }
                    if (json.contains("username") && json["username"].is_string() &&
                        json.contains("password") && json["password"].is_string()) {
                        std::string u = json["username"].get<std::string>();
                        std::string p = json["password"].get<std::string>();
                        auto c_res = challenge_provider_->authenticate_credentials(u, p);
                        if (c_res.has_value() && c_res.value().has_value()) {
                            user = *c_res.value();
                        }
                    }
                } catch (...) {}
            }

            // 2. If no credentials in body, try headers / existing session
            if (!user.has_value()) {
                auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
                if (auth_res.has_value() && auth_res.value().has_value()) {
                    user = *auth_res.value();
                }
            }

            if (!user.has_value()) {
                send_json(res, "401 Unauthorized", {
                    {"error", "Unauthorized"},
                    {"message", "Valid credentials or session required to issue personal access token"}
                });
                return;
            }

            auto sess_res = session_manager_->create_session(
                user->user_id,
                ttl_hours,
                ip,
                user_agent,
                token_name
            );

            if (!sess_res.has_value()) {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to issue token"}});
                return;
            }

            auto session = sess_res.value();
            nlohmann::json resp;
            resp["token"] = session.raw_token;
            resp["name"] = session.name;
            resp["token_prefix"] = session.token_prefix;
            resp["expires_at"] = session.expires_at;
            resp["user"] = user->to_json();

            send_json(res, "201 Created", resp);
        });
    });

    // GET /api/v1/auth/tokens
    app.get("/api/v1/auth/tokens", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));

        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto user = *auth_res.value();
        auto list_res = session_manager_->list_user_sessions(user.user_id);
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to retrieve tokens"}});
            return;
        }

        nlohmann::json tokens_json = nlohmann::json::array();
        for (const auto& item : list_res.value()) {
            tokens_json.push_back(item.to_json());
        }

        send_json(res, "200 OK", {{"tokens", tokens_json}});
    });

    // DELETE /api/v1/auth/tokens/:hash
    app.del("/api/v1/auth/tokens/:hash", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));

        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string token_hash = url_decode(req->getParameter(0));
        if (token_hash.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Missing token hash"}});
            return;
        }

        auto user = *auth_res.value();
        auto del_res = session_manager_->revoke_session_by_hash(user.user_id, token_hash);
        if (!del_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to revoke token"}});
            return;
        }

        if (!del_res.value()) {
            send_json(res, "404 Not Found", {{"error", "Token not found"}});
            return;
        }

        send_json(res, "200 OK", {{"status", "revoked"}, {"token_hash", token_hash}});
    });

    // =========================================================================
    // Workspace & Document CRUD REST Endpoints (Step 2.3)
    // =========================================================================

    // GET /api/v1/workspaces/tree
    app.get("/api/v1/workspaces/tree", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto tree_res = document_service_->get_workspace_tree(*auth_res.value());
        if (!tree_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to load workspace tree"}});
            return;
        }

        send_json(res, "200 OK", {{"tree", tree_res.value()}});
    });

    // POST /api/v1/workspaces/directories
    app.post("/api/v1/workspaces/directories", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string dir_path;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("path") && json["path"].is_string()) {
                    dir_path = json["path"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (dir_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Field 'path' is required"}});
                return;
            }

            auto dir_res = document_service_->create_directory(dir_path, *auth_res.value());
            if (!dir_res.has_value()) {
                std::string res_str = (dir_res.error() == ErrorCode::PermissionDenied) ? "DENIED" : "ERROR";
                audit_change(user_agent, "CREATE_DIRECTORY", dir_path, res_str, *auth_res.value());
                if (dir_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (dir_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid path specification"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to create directory"}});
                }
                return;
            }

            audit_change(user_agent, "CREATE_DIRECTORY", dir_res.value(), "SUCCESS", *auth_res.value());
            send_json(res, "201 Created", nlohmann::json{{"path", dir_res.value()}, {"is_directory", true}});
        });
    });

    // PATCH /api/v1/workspaces/directories (and POST /move, /rename)
    auto handle_rename_dir = [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string old_path;
            std::string new_path;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("old_path") && json["old_path"].is_string()) {
                    old_path = json["old_path"].get<std::string>();
                } else if (json.contains("path") && json["path"].is_string()) {
                    old_path = json["path"].get<std::string>();
                }
                if (json.contains("new_path") && json["new_path"].is_string()) {
                    new_path = json["new_path"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (old_path.empty() || new_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Fields 'old_path' (or 'path') and 'new_path' are required"}});
                return;
            }

            auto rename_res = document_service_->rename_directory(old_path, new_path, *auth_res.value());
            if (!rename_res.has_value()) {
                std::string res_str = (rename_res.error() == ErrorCode::PermissionDenied) ? "DENIED" : "ERROR";
                audit_change(user_agent, "RENAME_DIRECTORY", old_path, res_str, *auth_res.value(), std::nullopt, {{"new_path", new_path}});
                if (rename_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (rename_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Directory not found"}});
                } else if (rename_res.error() == ErrorCode::AlreadyExists) {
                    send_json(res, "409 Conflict", {{"error", "Destination path already exists"}});
                } else if (rename_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid path specification"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to rename directory"}});
                }
                return;
            }

            audit_change(user_agent, "RENAME_DIRECTORY", old_path, "SUCCESS", *auth_res.value(), std::nullopt, {{"old_path", old_path}, {"new_path", rename_res.value()}});

            if (room_manager_) {
                std::string norm_old = old_path;
                while (!norm_old.empty() && norm_old.front() == '/') norm_old.erase(0, 1);
                while (!norm_old.empty() && norm_old.back() == '/') norm_old.pop_back();

                std::string norm_new = rename_res.value();
                while (!norm_new.empty() && norm_new.front() == '/') norm_new.erase(0, 1);
                while (!norm_new.empty() && norm_new.back() == '/') norm_new.pop_back();

                std::string old_prefix = norm_old + "/";
                for (auto& room : room_manager_->get_all_rooms()) {
                    if (!room) continue;
                    std::string cur_path = room->fs_path();
                    while (!cur_path.empty() && cur_path.front() == '/') cur_path.erase(0, 1);
                    while (!cur_path.empty() && cur_path.back() == '/') cur_path.pop_back();

                    if (cur_path == norm_old) {
                        room->set_fs_path(norm_new);
                    } else if (cur_path.starts_with(old_prefix)) {
                        std::string updated_path = norm_new + cur_path.substr(norm_old.length());
                        room->set_fs_path(std::move(updated_path));
                    }
                }

                std::lock_guard lock(sockets_mutex_);
                for (auto& [doc_id, sockets] : active_sockets_) {
                    for (void* ptr : sockets) {
                        auto* ws = static_cast<uWS::WebSocket<false, true, collab::CollabSocketData>*>(ptr);
                        auto* data = ws->getUserData();
                        if (data) {
                            std::string cur_path = data->fs_path;
                            while (!cur_path.empty() && cur_path.front() == '/') cur_path.erase(0, 1);
                            while (!cur_path.empty() && cur_path.back() == '/') cur_path.pop_back();
                            if (cur_path == norm_old) {
                                data->fs_path = norm_new;
                            } else if (cur_path.starts_with(old_prefix)) {
                                data->fs_path = norm_new + cur_path.substr(norm_old.length());
                            }
                        }
                    }
                }
            }

            send_json(res, "200 OK", {
                {"status", "success"},
                {"old_path", old_path},
                {"new_path", rename_res.value()}
            });
        });
    };

    app.patch("/api/v1/workspaces/directories", handle_rename_dir);
    app.post("/api/v1/workspaces/directories/move", handle_rename_dir);
    app.post("/api/v1/workspaces/directories/rename", handle_rename_dir);

    // DELETE /api/v1/workspaces/directories (and POST /delete)
    auto handle_delete_dir = [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto cleanup_rooms = [this](const std::string& path) {
            std::string norm_del = path;
            while (!norm_del.empty() && norm_del.front() == '/') norm_del.erase(0, 1);
            while (!norm_del.empty() && norm_del.back() == '/') norm_del.pop_back();
            std::string del_prefix = norm_del + "/";

            if (room_manager_) {
                for (auto& room : room_manager_->get_all_rooms()) {
                    if (!room) continue;
                    std::string cur_path = room->fs_path();
                    while (!cur_path.empty() && cur_path.front() == '/') cur_path.erase(0, 1);
                    while (!cur_path.empty() && cur_path.back() == '/') cur_path.pop_back();
                    if (cur_path == norm_del || cur_path.starts_with(del_prefix)) {
                        std::string doc_id = room->document_id();
                        room->mark_clean();
                        room_manager_->remove_room(doc_id);
                        if (persistence_worker_) {
                            persistence_worker_->clear_flush_failure(doc_id);
                        }
                        close_document_sockets(doc_id);
                    }
                }
            }
            close_directory_sockets(norm_del);
        };

        std::string query_path = url_decode(req->getQuery("path"));
        if (query_path.empty()) {
            query_path = url_decode(req->getQuery("directory_path"));
        }

        if (!query_path.empty()) {
            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            auto del_res = document_service_->delete_directory(query_path, *auth_res.value());
            if (!del_res.has_value()) {
                std::string res_str = (del_res.error() == ErrorCode::PermissionDenied) ? "DENIED" :
                                      (del_res.error() == ErrorCode::NotFound) ? "NOT_FOUND" : "ERROR";
                audit_change(user_agent, "DELETE_DIRECTORY", query_path, res_str, *auth_res.value());
                if (del_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (del_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Directory not found"}});
                } else if (del_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid path specification"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to delete directory"}});
                }
                return;
            }

            audit_change(user_agent, "DELETE_DIRECTORY", query_path, "SUCCESS", *auth_res.value(), std::nullopt, {{"trash_id", del_res.value()}});
            cleanup_rooms(query_path);

            send_json(res, "200 OK", {
                {"status", "success"},
                {"path", query_path},
                {"trash_id", del_res.value()}
            });
            return;
        }

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup, cleanup_rooms](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string dir_path;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("path") && json["path"].is_string()) {
                    dir_path = json["path"].get<std::string>();
                } else if (json.contains("directory_path") && json["directory_path"].is_string()) {
                    dir_path = json["directory_path"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (dir_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Field 'path' is required"}});
                return;
            }

            auto del_res = document_service_->delete_directory(dir_path, *auth_res.value());
            if (!del_res.has_value()) {
                std::string res_str = (del_res.error() == ErrorCode::PermissionDenied) ? "DENIED" :
                                      (del_res.error() == ErrorCode::NotFound) ? "NOT_FOUND" : "ERROR";
                audit_change(user_agent, "DELETE_DIRECTORY", dir_path, res_str, *auth_res.value());
                if (del_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (del_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Directory not found"}});
                } else if (del_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid path specification"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to delete directory"}});
                }
                return;
            }

            audit_change(user_agent, "DELETE_DIRECTORY", dir_path, "SUCCESS", *auth_res.value(), std::nullopt, {{"trash_id", del_res.value()}});
            cleanup_rooms(dir_path);

            send_json(res, "200 OK", {
                {"status", "success"},
                {"path", dir_path},
                {"trash_id", del_res.value()}
            });
        });
    };

    app.del("/api/v1/workspaces/directories", handle_delete_dir);
    app.post("/api/v1/workspaces/directories/delete", handle_delete_dir);

    // POST /api/v1/workspaces/files?path=<relative_path>
    app.post("/api/v1/workspaces/files", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        std::string path_query = url_decode(req->getQuery("path"));
        std::string path_header = std::string(req->getHeader("x-file-path"));
        std::string target_path = !path_query.empty() ? path_query : path_header;
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, target_path, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            if (target_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "File path is required via ?path= query or X-File-Path header"}});
                return;
            }

            auto upload_res = document_service_->upload_workspace_file(target_path, *body, *auth_res.value());
            if (!upload_res.has_value()) {
                if (upload_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (upload_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid path specification"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to upload workspace file"}});
                }
                return;
            }

            send_json(res, "201 Created", upload_res.value().to_json(false));
        });
    });

    // GET /api/v1/workspaces/files?path=<relative_path>
    app.get("/api/v1/workspaces/files", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string token_query = url_decode(req->getQuery("token"));
        if (auth_hdr.empty() && !token_query.empty()) {
            auth_hdr = "Bearer " + token_query;
        }
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string path_param = url_decode(req->getQuery("path"));
        if (path_param.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Query parameter 'path' is required"}});
            return;
        }

        auto file_res = document_service_->read_workspace_file(path_param, *auth_res.value());
        if (!file_res.has_value()) {
            if (file_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "File not found"}});
            } else if (file_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to read file"}});
            }
            return;
        }

        std::string lower_p = path_param;
        for (auto& c : lower_p) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

        std::string content_type = "application/octet-stream";
        if (lower_p.ends_with(".png")) content_type = "image/png";
        else if (lower_p.ends_with(".jpg") || lower_p.ends_with(".jpeg")) content_type = "image/jpeg";
        else if (lower_p.ends_with(".gif")) content_type = "image/gif";
        else if (lower_p.ends_with(".svg")) content_type = "image/svg+xml";
        else if (lower_p.ends_with(".webp")) content_type = "image/webp";
        else if (lower_p.ends_with(".ico")) content_type = "image/x-icon";
        else if (lower_p.ends_with(".bmp")) content_type = "image/bmp";
        else if (lower_p.ends_with(".pdf")) content_type = "application/pdf";
        else if (lower_p.ends_with(".txt") || lower_p.ends_with(".log") || lower_p.ends_with(".md")) content_type = "text/plain; charset=utf-8";
        else if (lower_p.ends_with(".csv")) content_type = "text/csv; charset=utf-8";
        else if (lower_p.ends_with(".json")) content_type = "application/json; charset=utf-8";
        else if (lower_p.ends_with(".html") || lower_p.ends_with(".htm")) content_type = "text/html; charset=utf-8";
        else if (lower_p.ends_with(".xml")) content_type = "application/xml; charset=utf-8";
        else if (lower_p.ends_with(".mp4")) content_type = "video/mp4";
        else if (lower_p.ends_with(".webm")) content_type = "video/webm";
        else if (lower_p.ends_with(".mp3")) content_type = "audio/mpeg";
        else if (lower_p.ends_with(".wav")) content_type = "audio/wav";

        res->writeStatus("200 OK");
        write_cors_headers(res, req->getHeader("origin"));
        res->writeHeader("Content-Type", content_type);
        res->writeHeader("Content-Disposition", "inline");
        res->end(file_res.value());
    });

    // POST /api/v1/workspaces/checkouts
    app.post("/api/v1/workspaces/checkouts", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);
        std::string path_query = url_decode(req->getQuery("path"));

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, path_query, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string target_path = path_query;
            nlohmann::json metadata = nlohmann::json::object();
            if (!body->empty()) {
                try {
                    auto j = nlohmann::json::parse(*body);
                    if (target_path.empty() && j.contains("path") && j["path"].is_string()) {
                        target_path = j["path"].get<std::string>();
                    }
                    if (j.contains("metadata") && j["metadata"].is_object()) {
                        metadata = j["metadata"];
                    }
                } catch (...) {}
            }

            if (target_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Field 'path' is required"}});
                return;
            }

            auto chk_res = document_service_->checkout_document(target_path, *auth_res.value(), metadata);
            if (!chk_res.has_value()) {
                if (chk_res.error() == ErrorCode::Conflict) {
                    send_json(res, "409 Conflict", {{"error", "Document is currently checked out by another user"}});
                } else if (chk_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document not found"}});
                } else if (chk_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to check out document"}});
                }
                return;
            }

            send_json(res, "200 OK", chk_res.value().to_json(true));
        });
    });

    // DELETE /api/v1/workspaces/checkouts
    app.del("/api/v1/workspaces/checkouts", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);
        std::string path_query = url_decode(req->getQuery("path"));

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, path_query, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string target_path = path_query;
            if (target_path.empty() && !body->empty()) {
                try {
                    auto j = nlohmann::json::parse(*body);
                    if (j.contains("path") && j["path"].is_string()) {
                        target_path = j["path"].get<std::string>();
                    }
                } catch (...) {}
            }

            if (target_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Field 'path' is required"}});
                return;
            }

            auto cancel_res = document_service_->cancel_checkout(target_path, *auth_res.value());
            if (!cancel_res.has_value()) {
                if (cancel_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "No active checkout found for this path"}});
                } else if (cancel_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Cannot cancel checkout owned by another user"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to cancel checkout"}});
                }
                return;
            }

            send_json(res, "200 OK", {{"success", true}, {"path", target_path}});
        });
    });

    // POST /api/v1/workspaces/checkins
    app.post("/api/v1/workspaces/checkins", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        std::string path_query = url_decode(req->getQuery("path"));
        std::string path_hdr = std::string(req->getHeader("x-file-path"));
        std::string summary_query = url_decode(req->getQuery("summary"));
        std::string summary_hdr = std::string(req->getHeader("x-change-summary"));
        std::string content_type = std::string(req->getHeader("content-type"));

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, path_query, path_hdr, summary_query, summary_hdr, content_type, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string target_path = !path_query.empty() ? path_query : path_hdr;
            std::string summary = !summary_query.empty() ? summary_query : summary_hdr;
            std::string file_data = *body;

            if (content_type.find("application/json") != std::string::npos && !body->empty()) {
                try {
                    auto j = nlohmann::json::parse(*body);
                    if (target_path.empty() && j.contains("path") && j["path"].is_string()) {
                        target_path = j["path"].get<std::string>();
                    }
                    if (summary.empty() && j.contains("summary") && j["summary"].is_string()) {
                        summary = j["summary"].get<std::string>();
                    }
                    if (j.contains("content_base64") && j["content_base64"].is_string()) {
                        auto b64_res = auth::base64_decode(j["content_base64"].get<std::string>());
                        if (b64_res.has_value()) {
                            file_data = b64_res.value();
                        }
                    }
                } catch (...) {}
            }

            if (target_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Field 'path' is required"}});
                return;
            }

            auto in_res = document_service_->checkin_document(target_path, file_data, summary, *auth_res.value());
            if (!in_res.has_value()) {
                if (in_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document checkout not found"}});
                } else if (in_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Cannot check in document checked out by another user"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to check in document"}});
                }
                return;
            }

            send_json(res, "200 OK", in_res.value().to_json(false));
        });
    });

    // GET /api/v1/workspaces/checkouts
    app.get("/api/v1/workspaces/checkouts", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto list_res = document_service_->list_user_checkouts(*auth_res.value());
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list checkouts"}});
            return;
        }

        nlohmann::json arr = nlohmann::json::array();
        for (const auto& co : list_res.value()) {
            arr.push_back(co.to_json(co.user_id == auth_res.value()->user_id));
        }

        send_json(res, "200 OK", {{"checkouts", std::move(arr)}});
    });

    // GET /api/v1/workspaces/checkouts/status?path=<path>
    app.get("/api/v1/workspaces/checkouts/status", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string path_param = url_decode(req->getQuery("path"));
        if (path_param.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Query parameter 'path' is required"}});
            return;
        }

        auto st_res = document_service_->get_document_checkout(path_param);
        if (!st_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to fetch checkout status"}});
            return;
        }

        if (!st_res.value().has_value()) {
            send_json(res, "200 OK", {{"is_checked_out", false}, {"path", path_param}});
            return;
        }

        const auto& co = st_res.value().value();
        send_json(res, "200 OK", co.to_json(co.user_id == auth_res.value()->user_id));
    });

    // GET /api/v1/workspaces/checkouts/history?path=<path>
    app.get("/api/v1/workspaces/checkouts/history", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string path_param = url_decode(req->getQuery("path"));
        if (path_param.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Query parameter 'path' is required"}});
            return;
        }

        auto hist_res = document_service_->list_binary_revisions(path_param, *auth_res.value());
        if (!hist_res.has_value()) {
            if (hist_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list revisions"}});
            }
            return;
        }

        nlohmann::json arr = nlohmann::json::array();
        for (const auto& br : hist_res.value()) {
            arr.push_back(br.to_json());
        }

        send_json(res, "200 OK", {{"revisions", std::move(arr)}, {"path", path_param}});
    });

    // GET /api/v1/workspaces/checkouts/history/download?path=<path>&rev=<N>
    app.get("/api/v1/workspaces/checkouts/history/download", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string token_query = url_decode(req->getQuery("token"));
        if (auth_hdr.empty() && !token_query.empty()) {
            auth_hdr = "Bearer " + token_query;
        }
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string path_param = url_decode(req->getQuery("path"));
        std::string rev_param = url_decode(req->getQuery("rev"));
        int rev = 0;
        try {
            rev = std::stoi(rev_param);
        } catch (...) {
            send_json(res, "400 Bad Request", {{"error", "Valid 'rev' parameter is required"}});
            return;
        }

        auto content_res = document_service_->read_binary_revision_content(path_param, rev, *auth_res.value());
        if (!content_res.has_value()) {
            if (content_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Revision content not found"}});
            } else if (content_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to read revision"}});
            }
            return;
        }

        std::filesystem::path fp(path_param);
        std::string filename = "rev_" + std::to_string(rev) + "_" + fp.filename().string();

        res->writeStatus("200 OK");
        write_cors_headers(res, req->getHeader("origin"));
        res->writeHeader("Content-Type", "application/octet-stream");
        res->writeHeader("Content-Disposition", "attachment; filename=\"" + filename + "\"");
        res->end(content_res.value());
    });

    // GET /api/v1/workspaces/bundles/zip?path=<relative_path>
    app.get("/api/v1/workspaces/bundles/zip", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string token_query = url_decode(req->getQuery("token"));
        if (auth_hdr.empty() && !token_query.empty()) {
            auth_hdr = "Bearer " + token_query;
        }
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string path_param = url_decode(req->getQuery("path"));
        if (path_param.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Query parameter 'path' is required"}});
            return;
        }

        auto zip_res = document_service_->export_bundle_zip(path_param, *auth_res.value());
        if (!zip_res.has_value()) {
            if (zip_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Bundle or file not found"}});
            } else if (zip_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to export bundle zip"}});
            }
            return;
        }

        std::filesystem::path fp(path_param);
        std::string fn = fp.filename().string();
        if (fn.empty()) fn = "bundle";
        if (!fn.ends_with(".zip")) fn += ".zip";

        res->writeStatus("200 OK");
        write_cors_headers(res, req->getHeader("origin"));
        res->writeHeader("Content-Type", "application/zip");
        res->writeHeader("Content-Disposition", "attachment; filename=\"" + fn + "\"");
        res->end(zip_res.value());
    });

    // GET /api/v1/documents/:id/bundle.zip
    app.get("/api/v1/documents/:id/bundle.zip", [this](auto *res, auto *req) {
        std::string doc_id = std::string(req->getParameter(0));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string token_query = url_decode(req->getQuery("token"));
        if (auth_hdr.empty() && !token_query.empty()) {
            auth_hdr = "Bearer " + token_query;
        }
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto zip_res = document_service_->export_document_bundle_zip(doc_id, *auth_res.value());
        if (!zip_res.has_value()) {
            if (zip_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (zip_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to export bundle zip"}});
            }
            return;
        }

        res->writeStatus("200 OK");
        write_cors_headers(res, req->getHeader("origin"));
        res->writeHeader("Content-Type", "application/zip");
        res->writeHeader("Content-Disposition", "attachment; filename=\"bundle.zip\"");
        res->end(zip_res.value());
    });

    // GET /api/v1/workspaces/snippet-proxy?url=<encoded_url_or_endpoint>
    app.get("/api/v1/workspaces/snippet-proxy", [this](auto *res, auto *req) {
        std::string url_param = url_decode(req->getQuery("url"));
        if (url_param.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Missing url parameter"}}, {}, req->getHeader("origin"));
            return;
        }

        if (!snippet_fetcher_) {
            send_json(res, "500 Internal Server Error", {{"error", "Snippet fetcher not initialized"}}, {}, req->getHeader("origin"));
            return;
        }

        auto fetch_res = snippet_fetcher_->fetch(url_param);
        if (!fetch_res.success) {
            std::string status_str = "502 Bad Gateway";
            if (fetch_res.http_status == 400) status_str = "400 Bad Request";
            else if (fetch_res.http_status == 403) status_str = "403 Forbidden";
            else if (fetch_res.http_status == 404) status_str = "404 Not Found";

            send_json(res, status_str, {{"error", fetch_res.error_message}}, {}, req->getHeader("origin"));
            return;
        }

        res->writeStatus("200 OK");
        write_cors_headers(res, req->getHeader("origin"));
        res->writeHeader("Content-Type", "text/plain; charset=utf-8");
        res->writeHeader("Cache-Control", "public, max-age=60");
        res->end(fetch_res.content);
    });

    // GET /api/v1/workspaces/snippet-endpoints
    app.get("/api/v1/workspaces/snippet-endpoints", [this](auto *res, auto *req) {
        if (!snippet_fetcher_) {
            send_json(res, "200 OK", {
                {"endpoints", nlohmann::json::array()},
                {"allowed_hosts", nlohmann::json::array()}
            }, {}, req->getHeader("origin"));
            return;
        }

        send_json(res, "200 OK", {
            {"endpoints", snippet_fetcher_->list_endpoint_names()},
            {"allowed_hosts", snippet_fetcher_->list_allowed_hosts()}
        }, {}, req->getHeader("origin"));
    });

    // =========================================================================
    // TikZ Rendering & Content-Addressed SVG Cache Endpoints
    // =========================================================================

    // GET /api/v1/tikz/status
    app.get("/api/v1/tikz/status", [this](auto *res, auto *req) {
        std::string req_origin = std::string(req->getHeader("origin"));
        send_json(res, "200 OK", {
            {"enabled", tikz_renderer_ && tikz_renderer_->is_enabled()},
            {"version", std::string(renderer::TikzRenderer::kRendererVersion)}
        }, {}, req_origin);
    });

    // POST /api/v1/tikz/render
    app.post("/api/v1/tikz/render", [this](auto *res, auto *req) {
        std::string req_origin = std::string(req->getHeader("origin"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<std::atomic<bool>>(false);
        auto payload_too_large = std::make_shared<bool>(false);
        const size_t max_body = config_.tikz.max_source_bytes + 8192;

        res->onAborted([aborted]() {
            aborted->store(true, std::memory_order_release);
        });

        res->onData([this, res, body, aborted, payload_too_large, max_body,
                     req_origin, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](
            std::string_view chunk, bool is_last
        ) {
            if (aborted->load(std::memory_order_acquire)) return;
            if (body->size() + chunk.size() > max_body) {
                *payload_too_large = true;
            } else {
                body->append(chunk.data(), chunk.size());
            }
            if (!is_last) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}}, {}, req_origin);
                return;
            }

            if (*payload_too_large) {
                send_json(res, "413 Payload Too Large", {{"error", "TikZ request payload too large"}}, {}, req_origin);
                return;
            }

            if (!tikz_renderer_ || !tikz_renderer_->is_enabled()) {
                send_json(res, "503 Service Unavailable", {
                    {"error", "TikZ rendering is disabled on this server"},
                    {"details", "Enable tikz.enabled in config.yaml and run the tikz-renderer sidecar."}
                }, {}, req_origin);
                return;
            }

            std::string source;
            try {
                auto json_body = nlohmann::json::parse(*body);
                if (!json_body.is_object() || !json_body.contains("source") || !json_body["source"].is_string()) {
                    send_json(res, "400 Bad Request", {{"error", "Missing required string field 'source'"}}, {}, req_origin);
                    return;
                }
                source = json_body["source"].get<std::string>();
            } catch (const std::exception& e) {
                send_json(res, "400 Bad Request", {{"error", std::string("Invalid JSON: ") + e.what()}}, {}, req_origin);
                return;
            }

            auto* loop = static_cast<uWS::Loop*>(uws_loop_);
            bool posted = tikz_thread_pool_ && tikz_thread_pool_->post(
                [this, loop, res, aborted, source = std::move(source), req_origin]() mutable {
                    if (aborted->load(std::memory_order_acquire)) return;

                    auto render_res = tikz_renderer_->render(source);
                    if (aborted->load(std::memory_order_acquire)) return;

                    loop->defer([this, res, aborted, render_res = std::move(render_res), req_origin]() {
                        if (aborted->load(std::memory_order_acquire)) return;

                        if (render_res.ok) {
                            send_json(res, "200 OK", {
                                {"hash", render_res.hash},
                                {"url", "/api/v1/tikz/" + render_res.hash + ".svg"},
                                {"cached", render_res.cached}
                            }, {}, req_origin);
                            return;
                        }

                        std::string status_str = "500 Internal Server Error";
                        if (render_res.http_status == 400) status_str = "400 Bad Request";
                        else if (render_res.http_status == 413) status_str = "413 Payload Too Large";
                        else if (render_res.http_status == 422) status_str = "422 Unprocessable Entity";
                        else if (render_res.http_status == 502) status_str = "502 Bad Gateway";
                        else if (render_res.http_status == 503) status_str = "503 Service Unavailable";
                        else if (render_res.http_status == 504) status_str = "504 Gateway Timeout";

                        send_json(res, status_str, {
                            {"error", render_res.error},
                            {"details", render_res.details},
                            {"hash", render_res.hash}
                        }, {}, req_origin);
                    });
                }
            );

            if (!posted) {
                send_json(res, "503 Service Unavailable", {{"error", "TikZ render queue unavailable"}}, {}, req_origin);
            }
        });
    });

    // GET /api/v1/tikz/:hash (accepts <64-hex>.svg or <64-hex>)
    app.get("/api/v1/tikz/:hash", [this](auto *res, auto *req) {
        std::string req_origin = std::string(req->getHeader("origin"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}}, {}, req_origin);
            return;
        }

        std::string param = std::string(req->getParameter(0));
        if (param.ends_with(".svg")) {
            param.resize(param.size() - 4);
        }

        if (!renderer::TikzRenderer::is_valid_hash(param)) {
            send_json(res, "400 Bad Request", {{"error", "Invalid TikZ cache hash"}}, {}, req_origin);
            return;
        }

        if (!tikz_renderer_) {
            send_json(res, "404 Not Found", {{"error", "TikZ artifact not found"}}, {}, req_origin);
            return;
        }

        auto svg = tikz_renderer_->get_cached_svg(param);
        if (!svg.has_value()) {
            send_json(res, "404 Not Found", {{"error", "TikZ artifact not cached"}}, {}, req_origin);
            return;
        }

        res->writeStatus("200 OK");
        write_cors_headers(res, req_origin);
        res->writeHeader("Content-Type", "image/svg+xml; charset=utf-8");
        res->writeHeader("Cache-Control", "private, max-age=31536000, immutable");
        res->writeHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        res->writeHeader("X-Content-Type-Options", "nosniff");
        res->end(*svg);
    });

    // GET /api/v1/workspaces/directory-details?path=<relative_path>
    app.get("/api/v1/workspaces/directory-details", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string path_param = url_decode(req->getQuery("path"));
        auto dash_res = document_service_->get_directory_dashboard(path_param, *auth_res.value());
        if (!dash_res.has_value()) {
            if (dash_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Directory not found"}});
            } else if (dash_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to get directory details"}});
            }
            return;
        }

        send_json(res, "200 OK", dash_res.value());
    });

    // GET /api/v1/workspaces/permissions?target_type=...&target_id=...&directory_path=...
    app.get("/api/v1/workspaces/permissions", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string target_type = url_decode(req->getQuery("target_type"));
        std::string target_id = url_decode(req->getQuery("target_id"));
        std::string directory_path = url_decode(req->getQuery("directory_path"));
        if (target_type.empty()) {
            target_type = !target_id.empty() ? "DOCUMENT" : "DIRECTORY";
        }
        for (auto& c : target_type) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));

        auto perm_res = document_service_->get_node_permissions(target_type, target_id, directory_path, *auth_res.value());
        if (!perm_res.has_value()) {
            if (perm_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Node not found"}});
            } else if (perm_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to retrieve permissions"}});
            }
            return;
        }

        send_json(res, "200 OK", perm_res.value());
    });

    // POST /api/v1/workspaces/permissions
    app.post("/api/v1/workspaces/permissions", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string target_type;
            std::string target_id;
            std::string dir_path;
            std::string grantee_type;
            std::string grantee_id;
            std::string access_level;
            bool is_inheritable = true;

            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("target_type") && json["target_type"].is_string()) target_type = json["target_type"].get<std::string>();
                if (json.contains("target_id") && json["target_id"].is_string()) target_id = json["target_id"].get<std::string>();
                if (json.contains("directory_path") && json["directory_path"].is_string()) dir_path = json["directory_path"].get<std::string>();
                if (json.contains("grantee_type") && json["grantee_type"].is_string()) grantee_type = json["grantee_type"].get<std::string>();
                if (json.contains("grantee_id") && json["grantee_id"].is_string()) grantee_id = json["grantee_id"].get<std::string>();
                if (json.contains("access_level") && json["access_level"].is_string()) access_level = json["access_level"].get<std::string>();
                if (json.contains("is_inheritable") && json["is_inheritable"].is_boolean()) is_inheritable = json["is_inheritable"].get<bool>();
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (target_type.empty()) {
                target_type = !target_id.empty() ? "DOCUMENT" : "DIRECTORY";
            }
            for (auto& c : target_type) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));

            auto set_res = document_service_->set_node_permission(
                target_type, target_id, dir_path, grantee_type, grantee_id, access_level, is_inheritable, *auth_res.value()
            );
            if (!set_res.has_value()) {
                std::string res_str = (set_res.error() == ErrorCode::PermissionDenied) ? "DENIED" : "ERROR";
                audit_change(user_agent, "SET_PERMISSION", dir_path, res_str, *auth_res.value(),
                             target_id.empty() ? std::nullopt : std::optional<std::string>(target_id),
                             {{"target_type", target_type}, {"grantee_type", grantee_type}, {"grantee_id", grantee_id}, {"access_level", access_level}});
                if (set_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (set_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid permission parameters"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to set permission"}});
                }
                return;
            }

            audit_change(user_agent, "SET_PERMISSION", dir_path, "SUCCESS", *auth_res.value(),
                         target_id.empty() ? std::nullopt : std::optional<std::string>(target_id),
                         {{"target_type", target_type}, {"grantee_type", grantee_type}, {"grantee_id", grantee_id}, {"access_level", access_level}});

            send_json(res, "200 OK", set_res.value());
        });
    });

    // POST /api/v1/workspaces/permissions/test
    app.post("/api/v1/workspaces/permissions/test", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string target_type;
            std::string target_id;
            std::string dir_path;
            std::string subject_type;
            std::string subject_id;

            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("target_type") && json["target_type"].is_string()) target_type = json["target_type"].get<std::string>();
                if (json.contains("target_id") && json["target_id"].is_string()) target_id = json["target_id"].get<std::string>();
                if (json.contains("directory_path") && json["directory_path"].is_string()) dir_path = json["directory_path"].get<std::string>();
                if (json.contains("subject_type") && json["subject_type"].is_string()) subject_type = json["subject_type"].get<std::string>();
                if (json.contains("subject_id") && json["subject_id"].is_string()) subject_id = json["subject_id"].get<std::string>();
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (target_type.empty()) {
                target_type = !target_id.empty() ? "DOCUMENT" : "DIRECTORY";
            }
            for (auto& c : target_type) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));

            auto test_res = document_service_->test_node_permission(
                target_type, target_id, dir_path, subject_type, subject_id, *auth_res.value()
            );
            if (!test_res.has_value()) {
                if (test_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (test_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Target or subject not found"}});
                } else if (test_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid test parameters"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to test permissions"}});
                }
                return;
            }

            send_json(res, "200 OK", test_res.value());
        });
    });

    // GET /api/v1/workspaces/permissions/test
    app.get("/api/v1/workspaces/permissions/test", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string target_type = url_decode(req->getQuery("target_type"));
        std::string target_id = url_decode(req->getQuery("target_id"));
        std::string dir_path = url_decode(req->getQuery("directory_path"));
        std::string subject_type = url_decode(req->getQuery("subject_type"));
        std::string subject_id = url_decode(req->getQuery("subject_id"));

        if (target_type.empty()) {
            target_type = !target_id.empty() ? "DOCUMENT" : "DIRECTORY";
        }
        for (auto& c : target_type) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));

        auto test_res = document_service_->test_node_permission(
            target_type, target_id, dir_path, subject_type, subject_id, *auth_res.value()
        );
        if (!test_res.has_value()) {
            if (test_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else if (test_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Target or subject not found"}});
            } else if (test_res.error() == ErrorCode::InvalidArgument) {
                send_json(res, "400 Bad Request", {{"error", "Invalid test parameters"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to test permissions"}});
            }
            return;
        }

        send_json(res, "200 OK", test_res.value());
    });

    // DELETE /api/v1/workspaces/permissions/:id
    app.del("/api/v1/workspaces/permissions/:id", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string perm_id_str = std::string(req->getParameter(0));
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        int64_t perm_id = 0;
        try {
            perm_id = std::stoll(perm_id_str);
        } catch (...) {
            send_json(res, "400 Bad Request", {{"error", "Invalid permission ID"}});
            return;
        }

        auto del_res = document_service_->delete_node_permission(perm_id, *auth_res.value());
        if (!del_res.has_value()) {
            std::string res_str = (del_res.error() == ErrorCode::PermissionDenied) ? "DENIED" :
                                  (del_res.error() == ErrorCode::NotFound) ? "NOT_FOUND" : "ERROR";
            audit_change(user_agent, "DELETE_PERMISSION", "", res_str, *auth_res.value(), std::nullopt, {{"permission_id", perm_id}});
            if (del_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else if (del_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Permission not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to delete permission"}});
            }
            return;
        }

        audit_change(user_agent, "DELETE_PERMISSION", "", "SUCCESS", *auth_res.value(), std::nullopt, {{"permission_id", perm_id}});
        send_json(res, "200 OK", {{"status", "deleted"}});
    });

    // PATCH /api/v1/workspaces/permissions/owner
    app.patch("/api/v1/workspaces/permissions/owner", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string target_type;
            std::string target_id;
            std::string dir_path;
            std::string new_owner_user_id;
            std::string new_owner_team_id;

            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("target_type") && json["target_type"].is_string()) target_type = json["target_type"].get<std::string>();
                if (json.contains("target_id") && json["target_id"].is_string()) target_id = json["target_id"].get<std::string>();
                if (json.contains("directory_path") && json["directory_path"].is_string()) dir_path = json["directory_path"].get<std::string>();
                if (json.contains("new_owner_user_id") && json["new_owner_user_id"].is_string()) new_owner_user_id = json["new_owner_user_id"].get<std::string>();
                if (json.contains("new_owner_team_id") && json["new_owner_team_id"].is_string()) new_owner_team_id = json["new_owner_team_id"].get<std::string>();
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (target_type.empty()) {
                target_type = !target_id.empty() ? "DOCUMENT" : "DIRECTORY";
            }
            for (auto& c : target_type) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));

            auto trans_res = document_service_->transfer_node_ownership(
                target_type, target_id, dir_path, new_owner_user_id, new_owner_team_id, *auth_res.value()
            );
            if (!trans_res.has_value()) {
                std::string res_str = (trans_res.error() == ErrorCode::PermissionDenied) ? "DENIED" : "ERROR";
                audit_change(user_agent, "TRANSFER_OWNERSHIP", dir_path, res_str, *auth_res.value(),
                             target_id.empty() ? std::nullopt : std::optional<std::string>(target_id),
                             {{"new_owner_user_id", new_owner_user_id}, {"new_owner_team_id", new_owner_team_id}});
                if (trans_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to transfer ownership"}});
                }
                return;
            }

            audit_change(user_agent, "TRANSFER_OWNERSHIP", dir_path, "SUCCESS", *auth_res.value(),
                         target_id.empty() ? std::nullopt : std::optional<std::string>(target_id),
                         {{"new_owner_user_id", new_owner_user_id}, {"new_owner_team_id", new_owner_team_id}});

            send_json(res, "200 OK", {{"status", "transferred"}});
        });
    });

    // GET /api/v1/workspaces/principals
    app.get("/api/v1/workspaces/principals", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto princ_res = document_service_->get_assignable_principals(*auth_res.value());
        if (!princ_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to retrieve principals"}});
            return;
        }

        send_json(res, "200 OK", princ_res.value());
    });

    // GET /api/v1/documents/by-path/html
    app.get("/api/v1/documents/by-path/html", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string path_param = url_decode(req->getQuery("path"));
        if (path_param.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Query parameter 'path' is required"}});
            return;
        }

        size_t hash_pos = path_param.find('#');
        if (hash_pos != std::string::npos) {
            path_param = path_param.substr(0, hash_pos);
        }

        std::string standalone_param = std::string(req->getQuery("standalone"));
        std::string reviews_param = std::string(req->getQuery("include_reviews"));
        bool standalone = (standalone_param == "true" || standalone_param == "1");
        bool include_reviews = (reviews_param == "true" || reviews_param == "1");

        auto doc_res = document_service_->get_document_by_path(path_param, *auth_res.value());
        if (!doc_res.has_value()) {
            if (doc_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (doc_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to retrieve document"}});
            }
            return;
        }

        renderer::ReviewBundle reviews;
        if (include_reviews) {
            auto reviews_res = document_service_->get_document_reviews(doc_res.value().id, *auth_res.value());
            if (reviews_res.has_value()) {
                reviews = std::move(reviews_res.value());
            }
        }

        renderer::RenderOptions opts{
            .standalone = standalone,
            .title = doc_res.value().title.empty() ? "Document" : doc_res.value().title,
            .include_reviews = include_reviews,
            .tikz_svg_resolver = [this](std::string_view src) -> std::optional<std::string> {
                if (!tikz_renderer_) return std::nullopt;
                auto hash = renderer::TikzRenderer::compute_hash(src);
                return tikz_renderer_->get_cached_svg(hash);
            }
        };

        std::string content = doc_res.value().content;
        if (room_manager_) {
            auto active_room = room_manager_->get_room(doc_res.value().id);
            if (active_room) {
                content = active_room->get_content();
            }
        }

        std::string html = renderer::MarkdownRenderer::render_to_html(content, opts, reviews);
        send_html(res, "200 OK", html);
    });

    // GET /api/v1/documents/by-path
    app.get("/api/v1/documents/by-path", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string path_param = url_decode(req->getQuery("path"));
        if (path_param.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Query parameter 'path' is required"}});
            return;
        }

        size_t hash_pos = path_param.find('#');
        if (hash_pos != std::string::npos) {
            path_param = path_param.substr(0, hash_pos);
        }

        auto doc_res = document_service_->get_document_by_path(path_param, *auth_res.value());
        if (!doc_res.has_value()) {
            if (doc_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (doc_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to retrieve document"}});
            }
            return;
        }

        auto doc = doc_res.value();
        if (room_manager_) {
            auto active_room = room_manager_->get_room(doc.id);
            if (active_room) {
                doc.content = active_room->get_content();
            }
        }

        send_json(res, "200 OK", doc.to_json(true));
    });

    // POST /api/v1/documents
    app.post("/api/v1/documents", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            document::CreateDocumentRequest create_req;
            std::optional<std::string> opt_llm_model;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("path") && json["path"].is_string()) {
                    create_req.path = json["path"].get<std::string>();
                }
                if (json.contains("content") && json["content"].is_string()) {
                    create_req.content = json["content"].get<std::string>();
                }
                if (json.contains("title") && json["title"].is_string()) {
                    create_req.title = json["title"].get<std::string>();
                }
                if (json.contains("is_bundle") && json["is_bundle"].is_boolean()) {
                    create_req.is_bundle = json["is_bundle"].get<bool>();
                }
                if (json.contains("number_headers") && json["number_headers"].is_boolean()) {
                    create_req.number_headers = json["number_headers"].get<bool>();
                }
                if (json.contains("llm_model") && json["llm_model"].is_string()) {
                    opt_llm_model = json["llm_model"].get<std::string>();
                } else if (json.contains("llm") && json["llm"].is_string()) {
                    opt_llm_model = json["llm"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (!opt_llm_model.has_value()) {
                std::string header_llm = header_lookup("x-llm-model");
                if (!header_llm.empty()) {
                    opt_llm_model = std::move(header_llm);
                }
            }
            create_req.llm_model = opt_llm_model;

            if (create_req.path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Field 'path' is required"}});
                return;
            }

            auto doc_res = document_service_->create_document(create_req, *auth_res.value());
            if (!doc_res.has_value()) {
                nlohmann::json err_details = {{"error", to_string(doc_res.error())}};
                if (opt_llm_model.has_value()) {
                    err_details["llm_model"] = *opt_llm_model;
                }
                audit_change(user_agent, "CREATE_DOCUMENT", create_req.path,
                             (doc_res.error() == ErrorCode::PermissionDenied) ? "DENIED" : "ERROR",
                             *auth_res.value(), std::nullopt, std::move(err_details));
                if (doc_res.error() == ErrorCode::AlreadyExists) {
                    send_json(res, "409 Conflict", {{"error", "Document already exists at path"}});
                } else if (doc_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (doc_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid path specification"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to create document"}});
                }
                return;
            }

            auto doc = doc_res.value();
            nlohmann::json audit_details = {{"title", doc.title}};
            if (opt_llm_model.has_value()) {
                audit_details["llm_model"] = *opt_llm_model;
            }
            audit_change(user_agent, "CREATE_DOCUMENT", doc.path, "SUCCESS",
                         *auth_res.value(), doc.id, std::move(audit_details));

            send_json(res, "201 Created", doc.to_json(true));
        });
    });

    // GET /api/v1/documents/:id/html
    app.get("/api/v1/documents/:id/html", [this](auto *res, auto *req) {
        std::string doc_id = std::string(req->getParameter(0));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string standalone_param = std::string(req->getQuery("standalone"));
        std::string reviews_param = std::string(req->getQuery("include_reviews"));
        bool standalone = (standalone_param == "true" || standalone_param == "1");
        bool include_reviews = (reviews_param == "true" || reviews_param == "1");

        auto doc_res = document_service_->get_document_by_id(doc_id, *auth_res.value());
        if (!doc_res.has_value()) {
            if (doc_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (doc_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to retrieve document"}});
            }
            return;
        }

        renderer::ReviewBundle reviews;
        if (include_reviews) {
            auto reviews_res = document_service_->get_document_reviews(doc_id, *auth_res.value());
            if (reviews_res.has_value()) {
                reviews = std::move(reviews_res.value());
            }
        }

        renderer::RenderOptions opts{
            .standalone = standalone,
            .title = doc_res.value().title.empty() ? "Document" : doc_res.value().title,
            .include_reviews = include_reviews,
            .tikz_svg_resolver = [this](std::string_view src) -> std::optional<std::string> {
                if (!tikz_renderer_) return std::nullopt;
                auto hash = renderer::TikzRenderer::compute_hash(src);
                return tikz_renderer_->get_cached_svg(hash);
            }
        };

        std::string content = doc_res.value().content;
        if (room_manager_) {
            auto active_room = room_manager_->get_room(doc_res.value().id);
            if (active_room) {
                content = active_room->get_content();
            }
        }

        std::string html = renderer::MarkdownRenderer::render_to_html(content, opts, reviews);
        send_html(res, "200 OK", html);
    });

    // GET /api/v1/documents/:id/raw
    app.get("/api/v1/documents/:id/raw", [this](auto *res, auto *req) {
        std::string doc_id = std::string(req->getParameter(0));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto raw_res = document_service_->get_document_raw(doc_id, *auth_res.value());
        if (!raw_res.has_value()) {
            if (raw_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (raw_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to read document"}});
            }
            return;
        }

        std::string raw_content = raw_res.value();
        if (room_manager_) {
            auto active_room = room_manager_->get_room(doc_id);
            if (active_room) {
                raw_content = active_room->get_content();
            }
        }

        res->writeStatus("200 OK");
        write_cors_headers(res, req->getHeader("origin"));
        res->writeHeader("Content-Type", "text/markdown; charset=utf-8");
        res->end(raw_content);
    });

    // GET /api/v1/documents/:id/revisions
    app.get("/api/v1/documents/:id/revisions", [this](auto *res, auto *req) {
        std::string doc_id = std::string(req->getParameter(0));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto revs_res = document_service_->list_revisions(doc_id, *auth_res.value());
        if (!revs_res.has_value()) {
            if (revs_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (revs_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list revisions"}});
            }
            return;
        }

        nlohmann::json out = nlohmann::json::array();
        for (const auto& r : *revs_res) {
            out.push_back(r.to_json(false));
        }
        send_json(res, "200 OK", out);
    });

    // GET /api/v1/documents/:id/revisions/:rev
    app.get("/api/v1/documents/:id/revisions/:rev", [this](auto *res, auto *req) {
        std::string doc_id = std::string(req->getParameter(0));
        std::string rev_param = std::string(req->getParameter(1));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        int rev_num = 0;
        try {
            rev_num = std::stoi(rev_param);
        } catch (...) {
            send_json(res, "400 Bad Request", {{"error", "Invalid revision number"}});
            return;
        }

        auto rev_res = document_service_->get_revision(doc_id, rev_num, *auth_res.value());
        if (!rev_res.has_value()) {
            if (rev_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Revision not found"}});
            } else if (rev_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to get revision"}});
            }
            return;
        }

        send_json(res, "200 OK", rev_res->to_json(true));
    });

    // PATCH /api/v1/documents/:id/move
    app.patch("/api/v1/documents/:id/move", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string doc_id = std::string(req->getParameter(0));
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, doc_id, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string new_path;
            std::optional<std::string> req_title;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("new_path") && json["new_path"].is_string()) {
                    new_path = json["new_path"].get<std::string>();
                }
                if (json.contains("title") && json["title"].is_string()) {
                    req_title = json["title"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (new_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Field 'new_path' is required"}});
                return;
            }

            auto doc_res = document_service_->move_document(doc_id, new_path, *auth_res.value(), req_title);
            if (!doc_res.has_value()) {
                std::string res_str = (doc_res.error() == ErrorCode::PermissionDenied) ? "DENIED" :
                                      (doc_res.error() == ErrorCode::NotFound) ? "NOT_FOUND" : "ERROR";
                audit_change(user_agent, "MOVE_DOCUMENT", new_path, res_str, *auth_res.value(), doc_id);
                if (doc_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document not found"}});
                } else if (doc_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (doc_res.error() == ErrorCode::AlreadyExists) {
                    send_json(res, "409 Conflict", {{"error", "Target path already exists"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to move document"}});
                }
                return;
            }

            audit_change(user_agent, "MOVE_DOCUMENT", doc_res.value().path, "SUCCESS", *auth_res.value(), doc_id, {{"new_path", doc_res.value().path}});

            if (room_manager_) {
                auto active_room = room_manager_->get_room(doc_id);
                if (active_room) {
                    active_room->set_fs_path(doc_res.value().path);
                }
                for (const auto& ref_id : doc_res.value().updated_referencing_docs) {
                    auto ref_room = room_manager_->get_room(ref_id);
                    if (ref_room) {
                        auto ref_doc = document_service_->get_document_by_id(ref_id, *auth_res.value());
                        if (ref_doc.has_value()) {
                            ref_room->set_content(ref_doc.value().content);
                            auto diff = ref_room->compute_sync_step2({});
                            if (!diff.empty()) {
                                std::string sync_msg;
                                sync_msg.reserve(2 + diff.size());
                                sync_msg.push_back('\x00');
                                sync_msg.push_back('\x02');
                                sync_msg.append(reinterpret_cast<const char*>(diff.data()), diff.size());
                                broadcast_to_room(ref_id, sync_msg, true);
                                if (storage_) {
                                    storage_->save_crdt_state(ref_id, diff);
                                }
                            }
                        }
                    }
                }
            }

            send_json(res, "200 OK", doc_res.value().to_json(false));
        });
    });

    // POST /api/v1/documents/:id/convert
    app.post("/api/v1/documents/:id/convert", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string doc_id = std::string(req->getParameter(0));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto conv_res = document_service_->convert_document(doc_id, *auth_res.value());
        if (!conv_res.has_value()) {
            if (conv_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (conv_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else if (conv_res.error() == ErrorCode::AlreadyExists) {
                send_json(res, "409 Conflict", {{"error", "Target destination already exists"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to convert document"}});
            }
            return;
        }

        if (room_manager_) {
            auto active_room = room_manager_->get_room(doc_id);
            if (active_room) {
                active_room->set_fs_path(conv_res.value().path);
            }
        }

        send_json(res, "200 OK", conv_res.value().to_json(false));
    });

    // POST /api/v1/documents/:id/assets
    app.post("/api/v1/documents/:id/assets", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string doc_id = std::string(req->getParameter(0));
        std::string fn_query = url_decode(req->getQuery("filename"));
        std::string fn_header = std::string(req->getHeader("x-asset-filename"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, doc_id, fn_query, fn_header, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string filename = !fn_query.empty() ? fn_query : fn_header;
            std::string_view data = *body;

            // Optional JSON format {"filename": "...", "content": "..."}
            if (filename.empty() && !body->empty() && body->front() == '{') {
                try {
                    auto json = nlohmann::json::parse(*body);
                    if (json.contains("filename") && json["filename"].is_string()) {
                        filename = json["filename"].get<std::string>();
                    }
                    if (json.contains("content") && json["content"].is_string()) {
                        *body = json["content"].get<std::string>();
                        data = *body;
                    }
                } catch (...) {}
            }

            if (filename.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Asset filename required via ?filename= query, X-Asset-Filename header, or JSON body"}});
                return;
            }

            auto upload_res = document_service_->upload_asset(doc_id, filename, data, *auth_res.value());
            if (!upload_res.has_value()) {
                if (upload_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document not found"}});
                } else if (upload_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to upload asset"}});
                }
                return;
            }

            send_json(res, "201 Created", nlohmann::json{
                {"filename", filename},
                {"path", upload_res.value()}
            });
        });
    });

    // POST /api/v1/documents/:id/assets/import
    app.post("/api/v1/documents/:id/assets/import", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string doc_id = std::string(req->getParameter(0));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, doc_id, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string source_path;
            std::string target_filename;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("source_path") && json["source_path"].is_string()) {
                    source_path = json["source_path"].get<std::string>();
                }
                if (json.contains("target_filename") && json["target_filename"].is_string()) {
                    target_filename = json["target_filename"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (source_path.empty()) {
                send_json(res, "400 Bad Request", {{"error", "source_path is required"}});
                return;
            }

            auto import_res = document_service_->import_asset_from_workspace(doc_id, source_path, target_filename, *auth_res.value());
            if (!import_res.has_value()) {
                if (import_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document or source file not found"}});
                } else if (import_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to import asset"}});
                }
                return;
            }

            std::string final_fn = target_filename;
            if (final_fn.empty()) {
                final_fn = std::filesystem::path(source_path).filename().string();
            }

            send_json(res, "201 Created", nlohmann::json{
                {"filename", final_fn},
                {"path", import_res.value()}
            });
        });
    });

    // GET /api/v1/documents/:id/assets/:filename
    app.get("/api/v1/documents/:id/assets/:filename", [this](auto *res, auto *req) {
        std::string doc_id = std::string(req->getParameter(0));
        std::string filename = std::string(req->getParameter(1));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto asset_res = document_service_->read_asset(doc_id, filename, *auth_res.value());
        if (!asset_res.has_value()) {
            if (asset_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Asset not found"}});
            } else if (asset_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to read asset"}});
            }
            return;
        }

        std::string content_type = "application/octet-stream";
        if (filename.ends_with(".png")) content_type = "image/png";
        else if (filename.ends_with(".jpg") || filename.ends_with(".jpeg")) content_type = "image/jpeg";
        else if (filename.ends_with(".svg")) content_type = "image/svg+xml";
        else if (filename.ends_with(".webp")) content_type = "image/webp";

        res->writeStatus("200 OK");
        write_cors_headers(res, req->getHeader("origin"));
        res->writeHeader("Content-Type", content_type);
        res->end(asset_res.value());
    });

    // GET /api/v1/documents/:id/assets
    app.get("/api/v1/documents/:id/assets", [this](auto *res, auto *req) {
        std::string doc_id = std::string(req->getParameter(0));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto assets_res = document_service_->list_document_assets(doc_id, *auth_res.value());
        if (!assets_res.has_value()) {
            if (assets_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (assets_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list assets"}});
            }
            return;
        }

        send_json(res, "200 OK", assets_res.value());
    });

    // DELETE /api/v1/documents/:id/assets/:filename
    app.del("/api/v1/documents/:id/assets/:filename", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string doc_id = std::string(req->getParameter(0));
        std::string filename = url_decode(req->getParameter(1));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto del_res = document_service_->delete_document_asset(doc_id, filename, *auth_res.value());
        if (!del_res.has_value()) {
            if (del_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Asset not found"}});
            } else if (del_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to delete asset"}});
            }
            return;
        }

        send_json(res, "200 OK", {{"status", "deleted"}});
    });

    // GET /api/v1/documents/:id
    app.get("/api/v1/documents/:id", [this](auto *res, auto *req) {
        std::string doc_id = std::string(req->getParameter(0));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto doc_res = document_service_->get_document_by_id(doc_id, *auth_res.value());
        if (!doc_res.has_value()) {
            if (doc_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (doc_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to read document"}});
            }
            return;
        }

        auto doc = doc_res.value();
        if (room_manager_) {
            auto active_room = room_manager_->get_room(doc.id);
            if (active_room) {
                doc.content = active_room->get_content();
            }
        }

        send_json(res, "200 OK", doc.to_json(true));
    });

    // PUT /api/v1/documents/:id
    app.put("/api/v1/documents/:id", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string doc_id = std::string(req->getParameter(0));
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, doc_id, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string content;
            std::optional<std::string> opt_content;
            std::optional<std::string> title;
            std::optional<bool> number_headers;
            std::optional<std::string> opt_llm_model;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("content") && json["content"].is_string()) {
                    opt_content = json["content"].get<std::string>();
                }
                if (json.contains("title") && json["title"].is_string()) {
                    title = json["title"].get<std::string>();
                }
                if (json.contains("number_headers") && json["number_headers"].is_boolean()) {
                    number_headers = json["number_headers"].get<bool>();
                }
                if (json.contains("llm_model") && json["llm_model"].is_string()) {
                    opt_llm_model = json["llm_model"].get<std::string>();
                } else if (json.contains("llm") && json["llm"].is_string()) {
                    opt_llm_model = json["llm"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (!opt_llm_model.has_value()) {
                std::string header_llm = header_lookup("x-llm-model");
                if (!header_llm.empty()) {
                    opt_llm_model = std::move(header_llm);
                }
            }

            auto doc_res = document_service_->update_document(doc_id, opt_content, title, *auth_res.value(), number_headers, opt_llm_model);
            if (!doc_res.has_value()) {
                nlohmann::json audit_details = nlohmann::json::object();
                if (opt_llm_model.has_value()) {
                    audit_details["llm_model"] = *opt_llm_model;
                }
                if (doc_res.error() == ErrorCode::PermissionDenied) {
                    std::cout << "[WARN] [EDIT_REJECTED] Rejected REST edit from user '"
                              << auth_res.value()->username << "' on document " << doc_id << ": Permission denied\n";
                    audit_change(user_agent, "UPDATE_DOCUMENT", "", "DENIED", *auth_res.value(), doc_id, audit_details);
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (doc_res.error() == ErrorCode::NotFound) {
                    audit_change(user_agent, "UPDATE_DOCUMENT", "", "NOT_FOUND", *auth_res.value(), doc_id, audit_details);
                    send_json(res, "404 Not Found", {{"error", "Document not found"}});
                } else {
                    std::cerr << "[ERROR] [SAVE] Failed to save document " << doc_id << ": " << to_string(doc_res.error()) << "\n";
                    audit_details["error"] = to_string(doc_res.error());
                    audit_change(user_agent, "UPDATE_DOCUMENT", "", "ERROR", *auth_res.value(), doc_id, audit_details);
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to update document"}});
                }
                return;
            }

            auto doc = doc_res.value();
            nlohmann::json succ_audit_details = nlohmann::json::object();
            if (opt_llm_model.has_value()) {
                succ_audit_details["llm_model"] = *opt_llm_model;
            }
            audit_change(user_agent, "UPDATE_DOCUMENT", doc.path, "SUCCESS", *auth_res.value(), doc.id, std::move(succ_audit_details));

            if (room_manager_) {
                auto active_room = room_manager_->get_room(doc.id);
                if (active_room) {
                    if (opt_content.has_value()) {
                        active_room->set_content(*opt_content);
                        auto diff = active_room->compute_sync_step2({});
                        if (!diff.empty()) {
                            std::string sync_msg;
                            sync_msg.reserve(2 + diff.size());
                            sync_msg.push_back('\x00');
                            sync_msg.push_back('\x02'); // Subtype 0x02: SyncStep2
                            sync_msg.append(reinterpret_cast<const char*>(diff.data()), diff.size());
                            broadcast_to_room(doc.id, sync_msg, true);
                            if (storage_) {
                                storage_->save_crdt_state(doc.id, diff);
                            }
                        }
                    }
                    doc.content = active_room->get_content();
                }
            }

            send_json(res, "200 OK", doc.to_json(true));
        });
    });

    // PATCH /api/v1/documents/:id
    app.patch("/api/v1/documents/:id", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string doc_id = std::string(req->getParameter(0));
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        auto header_lookup = make_header_lookup(req);

        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, doc_id, user_agent, auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, header_lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::optional<std::string> opt_content;
            std::optional<std::string> title;
            std::optional<bool> number_headers;
            std::optional<std::string> opt_llm_model;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("content") && json["content"].is_string()) {
                    opt_content = json["content"].get<std::string>();
                }
                if (json.contains("title") && json["title"].is_string()) {
                    title = json["title"].get<std::string>();
                }
                if (json.contains("number_headers") && json["number_headers"].is_boolean()) {
                    number_headers = json["number_headers"].get<bool>();
                }
                if (json.contains("llm_model") && json["llm_model"].is_string()) {
                    opt_llm_model = json["llm_model"].get<std::string>();
                } else if (json.contains("llm") && json["llm"].is_string()) {
                    opt_llm_model = json["llm"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (!opt_llm_model.has_value()) {
                std::string header_llm = header_lookup("x-llm-model");
                if (!header_llm.empty()) {
                    opt_llm_model = std::move(header_llm);
                }
            }

            auto doc_res = document_service_->update_document(doc_id, opt_content, title, *auth_res.value(), number_headers, opt_llm_model);
            if (!doc_res.has_value()) {
                nlohmann::json audit_details = nlohmann::json::object();
                if (opt_llm_model.has_value()) {
                    audit_details["llm_model"] = *opt_llm_model;
                }
                if (doc_res.error() == ErrorCode::PermissionDenied) {
                    std::cout << "[WARN] [EDIT_REJECTED] Rejected REST edit from user '"
                              << auth_res.value()->username << "' on document " << doc_id << ": Permission denied\n";
                    audit_change(user_agent, "UPDATE_DOCUMENT", "", "DENIED", *auth_res.value(), doc_id, audit_details);
                    send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
                } else if (doc_res.error() == ErrorCode::NotFound) {
                    audit_change(user_agent, "UPDATE_DOCUMENT", "", "NOT_FOUND", *auth_res.value(), doc_id, audit_details);
                    send_json(res, "404 Not Found", {{"error", "Document not found"}});
                } else {
                    std::cerr << "[ERROR] [SAVE] Failed to save document " << doc_id << ": " << to_string(doc_res.error()) << "\n";
                    audit_details["error"] = to_string(doc_res.error());
                    audit_change(user_agent, "UPDATE_DOCUMENT", "", "ERROR", *auth_res.value(), doc_id, audit_details);
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to update document"}});
                }
                return;
            }

            auto doc = doc_res.value();
            nlohmann::json succ_audit_details = nlohmann::json::object();
            if (opt_llm_model.has_value()) {
                succ_audit_details["llm_model"] = *opt_llm_model;
            }
            audit_change(user_agent, "UPDATE_DOCUMENT", doc.path, "SUCCESS", *auth_res.value(), doc.id, std::move(succ_audit_details));
            if (room_manager_) {
                auto active_room = room_manager_->get_room(doc.id);
                if (active_room) {
                    if (opt_content.has_value()) {
                        active_room->set_content(*opt_content);
                        auto diff = active_room->compute_sync_step2({});
                        if (!diff.empty()) {
                            std::string sync_msg;
                            sync_msg.reserve(2 + diff.size());
                            sync_msg.push_back('\x00');
                            sync_msg.push_back('\x02'); // Subtype 0x02: SyncStep2
                            sync_msg.append(reinterpret_cast<const char*>(diff.data()), diff.size());
                            broadcast_to_room(doc.id, sync_msg, true);
                            if (storage_) {
                                storage_->save_crdt_state(doc.id, diff);
                            }
                        }
                    }
                    doc.content = active_room->get_content();
                }
            }

            send_json(res, "200 OK", doc.to_json(true));
        });
    });

    // DELETE /api/v1/documents/:id
    app.del("/api/v1/documents/:id", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string doc_id = std::string(req->getParameter(0));
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto del_res = document_service_->delete_document(doc_id, *auth_res.value());
        if (!del_res.has_value()) {
            std::string res_str = (del_res.error() == ErrorCode::PermissionDenied) ? "DENIED" :
                                  (del_res.error() == ErrorCode::NotFound) ? "NOT_FOUND" : "ERROR";
            audit_change(user_agent, "DELETE_DOCUMENT", "", res_str, *auth_res.value(), doc_id);
            if (del_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (del_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Permission denied"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to delete document"}});
            }
            return;
        }

        audit_change(user_agent, "DELETE_DOCUMENT", "", "SUCCESS", *auth_res.value(), doc_id, {{"trash_id", del_res.value()}});

        if (room_manager_) {
            auto room = room_manager_->get_room(doc_id);
            if (room) {
                room->mark_clean();
                room_manager_->remove_room(doc_id);
                if (persistence_worker_) {
                    persistence_worker_->clear_flush_failure(doc_id);
                }
            }
        }
        close_document_sockets(doc_id);

        send_json(res, "200 OK", {{"status", "deleted"}, {"trash_id", del_res.value()}});
    });

    // GET /api/v1/users/me/recents
    app.get("/api/v1/users/me/recents", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        std::string limit_param = std::string(req->getQuery("limit"));
        size_t limit = 20;
        if (!limit_param.empty()) {
            try {
                limit = std::stoul(limit_param);
            } catch (...) {
                limit = 20;
            }
        }

        auto recents_res = document_service_->get_recent_documents(*auth_res.value(), limit);
        if (!recents_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to retrieve recents"}});
            return;
        }

        send_json(res, "200 OK", {{"recents", recents_res.value()}});
    });

    // PATCH /api/v1/users/me & PUT /api/v1/users/me: Self-service profile and password update
    auto handle_update_me = [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));
        std::string req_origin = std::string(req->getHeader("origin"));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {
                {"error", "Unauthorized"},
                {"message", "Authentication required"}
            }, {}, req_origin);
            return;
        }

        auto user = *auth_res.value();
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, user, req_origin](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            admin::UpdateUserRequest update_req;
            std::string current_password;
            std::string new_password;

            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("display_name") && json["display_name"].is_string()) {
                    std::string dn = json["display_name"].get<std::string>();
                    while (!dn.empty() && std::isspace(static_cast<unsigned char>(dn.front()))) dn.erase(dn.begin());
                    while (!dn.empty() && std::isspace(static_cast<unsigned char>(dn.back()))) dn.pop_back();
                    if (dn.empty()) {
                        send_json(res, "400 Bad Request", {{"error", "InvalidDisplayName"}, {"message", "Display name cannot be empty"}}, {}, req_origin);
                        return;
                    }
                    if (dn.size() > 128) {
                        send_json(res, "400 Bad Request", {{"error", "InvalidDisplayName"}, {"message", "Display name cannot exceed 128 characters"}}, {}, req_origin);
                        return;
                    }
                    update_req.display_name = dn;
                }
                if (json.contains("avatar_color") && json["avatar_color"].is_string()) {
                    std::string ac = json["avatar_color"].get<std::string>();
                    if (ac.size() == 7 && ac[0] == '#') {
                        update_req.avatar_color = ac;
                    }
                }
                if (json.contains("current_password") && json["current_password"].is_string()) {
                    current_password = json["current_password"].get<std::string>();
                }
                if (json.contains("new_password") && json["new_password"].is_string()) {
                    new_password = json["new_password"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "InvalidPayload"}, {"message", "Invalid JSON payload"}}, {}, req_origin);
                return;
            }

            // Password update validation
            if (!new_password.empty()) {
                if (config_.authn.provider != "challenge") {
                    send_json(res, "400 Bad Request", {
                        {"error", "PasswordChangeNotAllowed"},
                        {"message", "Password changes are disabled because authentication is delegated to an external identity provider."}
                    }, {}, req_origin);
                    return;
                }

                if (current_password.empty()) {
                    send_json(res, "400 Bad Request", {
                        {"error", "CurrentPasswordRequired"},
                        {"message", "Current password is required to set a new password."}
                    });
                    return;
                }

                if (!challenge_provider_) {
                    send_json(res, "500 Internal Server Error", {{"error", "Challenge provider unavailable"}}, {}, req_origin);
                    return;
                }

                auto verify_res = challenge_provider_->authenticate_credentials(user.username, current_password);
                if (!verify_res.has_value() || !verify_res.value().has_value()) {
                    send_json(res, "400 Bad Request", {
                        {"error", "InvalidPassword"},
                        {"message", "Current password is incorrect."}
                    }, {}, req_origin);
                    return;
                }

                if (new_password.size() < 6) {
                    send_json(res, "400 Bad Request", {
                        {"error", "PasswordTooShort"},
                        {"message", "New password must be at least 6 characters long."}
                    }, {}, req_origin);
                    return;
                }

                update_req.password = new_password;
            }

            if (!update_req.display_name.has_value() && !update_req.avatar_color.has_value() && !update_req.password.has_value()) {
                send_json(res, "400 Bad Request", {{"error", "NoUpdates"}, {"message", "No valid fields provided for update."}}, {}, req_origin);
                return;
            }

            auto upd_res = user_service_->update_user(user.user_id, update_req);
            if (!upd_res.has_value()) {
                if (upd_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "UserNotFound"}, {"message", "User not found"}}, {}, req_origin);
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "UpdateFailed"}, {"message", "Failed to update profile"}}, {}, req_origin);
                }
                return;
            }

            nlohmann::json resp;
            resp["status"] = "updated";
            resp["user"] = upd_res->to_json();
            resp["user"]["authn_provider"] = config_.authn.provider;
            resp["user"]["can_change_password"] = (config_.authn.provider == "challenge");
            resp["display_name"] = upd_res->display_name;
            send_json(res, "200 OK", resp, {}, req_origin);
        });
    };

    app.patch("/api/v1/users/me", handle_update_me);
    app.put("/api/v1/users/me", handle_update_me);

    // GET /api/v1/search
    app.get("/api/v1/search", [this](auto *res, auto *req) {
        try {
            std::string auth_hdr = std::string(req->getHeader("authorization"));
            std::string cookie_hdr = std::string(req->getHeader("cookie"));
            std::string del_header_name = config_.authn.delegated_header;
            std::string del_email_name = config_.authn.delegated_email_header;
            for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
            for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
            std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
            std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }

            std::string req_origin = std::string(req->getHeader("origin"));
            std::string query = url_decode(req->getQuery("q"));
            std::string path_prefix = url_decode(req->getQuery("path"));
            std::string limit_str = std::string(req->getQuery("limit"));
            size_t limit = 20;
            if (!limit_str.empty()) {
                try {
                    limit = std::stoul(limit_str);
                } catch (...) {
                    limit = 20;
                }
            }
            std::string title_only_str = std::string(req->getQuery("title_only"));
            bool title_only = (title_only_str == "true" || title_only_str == "1");

            // Concurrency limit check
            if (active_searches_.load(std::memory_order_relaxed) >= config_.server.max_concurrent_searches) {
                send_json(res, "429 Too Many Requests", {
                    {"error", "Too many concurrent searches. Please try again shortly."}
                }, {}, req_origin);
                return;
            }

            active_searches_.fetch_add(1, std::memory_order_relaxed);

            auto aborted = std::make_shared<std::atomic<bool>>(false);
            res->onAborted([aborted]() {
                aborted->store(true, std::memory_order_release);
            });

            auto* loop = static_cast<uWS::Loop*>(uws_loop_);
            bool posted = search_thread_pool_ && search_thread_pool_->post([this, loop, res, aborted,
                                                                           query = std::move(query),
                                                                           path_prefix = std::move(path_prefix),
                                                                           limit,
                                                                           user = *auth_res.value(),
                                                                           title_only,
                                                                           req_origin = std::move(req_origin)]() mutable {
                struct ActiveSearchGuard {
                    std::atomic<size_t>& counter;
                    ~ActiveSearchGuard() {
                        counter.fetch_sub(1, std::memory_order_relaxed);
                    }
                } guard{active_searches_};

                if (aborted->load(std::memory_order_acquire)) {
                    return;
                }

                bool timed_out = false;
                auto is_cancelled = [aborted]() {
                    return aborted->load(std::memory_order_relaxed);
                };

                auto search_res = document_service_->search_documents(
                    query,
                    path_prefix,
                    limit,
                    user,
                    title_only,
                    std::chrono::milliseconds(config_.server.search_timeout_ms),
                    &timed_out,
                    is_cancelled
                );

                if (aborted->load(std::memory_order_acquire)) {
                    return;
                }

                loop->defer([this, res, aborted, query = std::move(query), title_only,
                             timed_out, search_res = std::move(search_res), req_origin = std::move(req_origin)]() {
                    if (aborted->load(std::memory_order_acquire)) {
                        return;
                    }

                    if (!search_res.has_value()) {
                        send_json(res, "500 Internal Server Error", {{"error", "Search operation failed"}}, {}, req_origin);
                        return;
                    }

                    nlohmann::json resp = {
                        {"query", query},
                        {"title_only", title_only},
                        {"results", search_res.value()}
                    };
                    if (timed_out) {
                        resp["timed_out"] = true;
                    }
                    send_json(res, "200 OK", resp, {}, req_origin);
                });
            });

            if (!posted) {
                active_searches_.fetch_sub(1, std::memory_order_relaxed);
                send_json(res, "503 Service Unavailable", {{"error", "Server is shutting down"}}, {}, req_origin);
            }
        } catch (const std::exception& e) {
            std::cerr << "[ERROR] /api/v1/search unhandled exception: " << e.what() << "\n";
            send_json(res, "500 Internal Server Error", {{"error", "Search operation failed"}});
        } catch (...) {
            std::cerr << "[ERROR] /api/v1/search unknown unhandled exception\n";
            send_json(res, "500 Internal Server Error", {{"error", "Search operation failed"}});
        }
    });

    // GET /api/v1/trash
    app.get("/api/v1/trash", [this](auto *res, auto *req) {
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto trash_res = document_service_->list_trash(*auth_res.value());
        if (!trash_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list trash"}});
            return;
        }

        send_json(res, "200 OK", {{"trash", trash_res.value()}});
    });

    // POST /api/v1/trash/:id/restore
    app.post("/api/v1/trash/:id/restore", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string trash_id = url_decode(req->getParameter(0));
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto rest_res = document_service_->restore_trash_item(trash_id, "", *auth_res.value());
        if (!rest_res.has_value()) {
            audit_change(user_agent, "RESTORE_DOCUMENT", "", "ERROR", *auth_res.value(), std::nullopt, {{"trash_id", trash_id}});
            if (rest_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Trash entry not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to restore trash item"}});
            }
            return;
        }

        audit_change(user_agent, "RESTORE_DOCUMENT", rest_res.value().path, "SUCCESS", *auth_res.value(), rest_res.value().id, {{"trash_id", trash_id}});
        send_json(res, "200 OK", rest_res.value().to_json());
    });

    // DELETE /api/v1/trash/:id
    app.del("/api/v1/trash/:id", [this, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        std::string trash_id = url_decode(req->getParameter(0));
        std::string user_agent = std::string(req->getHeader("user-agent"));
        std::string auth_hdr = std::string(req->getHeader("authorization"));
        std::string cookie_hdr = std::string(req->getHeader("cookie"));
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
        std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

        auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return;
        }

        auto purge_res = document_service_->purge_trash_item(trash_id, *auth_res.value());
        if (!purge_res.has_value()) {
            audit_change(user_agent, "PURGE_TRASH", "", "ERROR", *auth_res.value(), std::nullopt, {{"trash_id", trash_id}});
            if (purge_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Trash entry not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to purge trash item"}});
            }
            return;
        }

        audit_change(user_agent, "PURGE_TRASH", "", "SUCCESS", *auth_res.value(), std::nullopt, {{"trash_id", trash_id}});

        send_json(res, "200 OK", {{"status", "purged"}, {"id", trash_id}});
    });

    // ==========================================================================
    // Admin REST API Endpoints (Step 2.5)
    // ==========================================================================
    auto get_auth_context = [this](auto* req) {
        struct AuthCtx {
            std::string auth_hdr;
            std::string cookie_hdr;
            std::string remote_user_hdr;
            std::string remote_email_hdr;
            std::function<std::string(std::string_view)> lookup;
        };
        std::string del_header_name = config_.authn.delegated_header;
        std::string del_email_name = config_.authn.delegated_email_header;
        for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        return AuthCtx{
            .auth_hdr = std::string(req->getHeader("authorization")),
            .cookie_hdr = std::string(req->getHeader("cookie")),
            .remote_user_hdr = std::string(req->getHeader(del_header_name)),
            .remote_email_hdr = std::string(req->getHeader(del_email_name)),
            .lookup = make_header_lookup(req)
        };
    };

    auto verify_admin_access = [this](const auto& ctx, auto* res) -> std::optional<auth::UserIdentity> {
        auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return std::nullopt;
        }
        if (!auth_res.value()->is_system_admin) {
            send_json(res, "403 Forbidden", {{"error", "Forbidden: Admin privileges required"}});
            return std::nullopt;
        }
        return auth_res.value();
    };

    // GET /api/v1/admin/users
    app.get("/api/v1/admin/users", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        auto list_res = user_service_->list_users();
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list users"}});
            return;
        }
        nlohmann::json arr = nlohmann::json::array();
        for (const auto& u : *list_res) {
            arr.push_back(u.to_json());
        }
        send_json(res, "200 OK", arr);
    });

    // POST /api/v1/admin/users
    app.post("/api/v1/admin/users", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, ctx, verify_admin_access](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto user_opt = verify_admin_access(ctx, res);
            if (!user_opt) return;

            admin::CreateUserRequest create_req;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("username") && json["username"].is_string()) {
                    create_req.username = json["username"].get<std::string>();
                }
                if (json.contains("password") && json["password"].is_string()) {
                    create_req.password = json["password"].get<std::string>();
                }
                if (json.contains("display_name") && json["display_name"].is_string()) {
                    create_req.display_name = json["display_name"].get<std::string>();
                }
                if (json.contains("avatar_color") && json["avatar_color"].is_string()) {
                    create_req.avatar_color = json["avatar_color"].get<std::string>();
                }
                if (json.contains("is_admin") && json["is_admin"].is_boolean()) {
                    create_req.is_system_admin = json["is_admin"].get<bool>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (create_req.username.empty() || create_req.password.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Missing username or password"}});
                return;
            }

            auto create_res = user_service_->create_user(create_req);
            if (!create_res.has_value()) {
                if (create_res.error() == ErrorCode::AlreadyExists) {
                    send_json(res, "409 Conflict", {{"error", "Username already exists"}});
                } else if (create_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid user parameters"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to create user"}});
                }
                return;
            }

            send_json(res, "201 Created", create_res->to_json());
        });
    });

    // GET /api/v1/admin/users/:id
    app.get("/api/v1/admin/users/:id", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        std::string user_id = std::string(req->getParameter(0));
        auto get_res = user_service_->get_user_by_id(user_id);
        if (!get_res.has_value()) {
            send_json(res, "404 Not Found", {{"error", "User not found"}});
            return;
        }
        send_json(res, "200 OK", get_res->to_json());
    });

    // PUT /api/v1/admin/users/:id
    app.put("/api/v1/admin/users/:id", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        std::string user_id = std::string(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, ctx, user_id, verify_admin_access](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto user_opt = verify_admin_access(ctx, res);
            if (!user_opt) return;

            admin::UpdateUserRequest update_req;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("display_name") && json["display_name"].is_string()) {
                    update_req.display_name = json["display_name"].get<std::string>();
                }
                if (json.contains("avatar_color") && json["avatar_color"].is_string()) {
                    update_req.avatar_color = json["avatar_color"].get<std::string>();
                }
                if (json.contains("is_admin") && json["is_admin"].is_boolean()) {
                    update_req.is_system_admin = json["is_admin"].get<bool>();
                }
                if (json.contains("password") && json["password"].is_string()) {
                    update_req.password = json["password"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            auto upd_res = user_service_->update_user(user_id, update_req);
            if (!upd_res.has_value()) {
                if (upd_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "User not found"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to update user"}});
                }
                return;
            }
            send_json(res, "200 OK", upd_res->to_json());
        });
    });

    // DELETE /api/v1/admin/users/:id
    app.del("/api/v1/admin/users/:id", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        std::string user_id = std::string(req->getParameter(0));
        auto del_res = user_service_->delete_user(user_id);
        if (!del_res.has_value()) {
            send_json(res, "404 Not Found", {{"error", "User not found"}});
            return;
        }
        send_json(res, "200 OK", {{"status", "deleted"}});
    });

    // POST /api/v1/admin/users/:id/kill-sessions & DELETE /api/v1/admin/users/:id/sessions
    auto handle_kill_sessions = [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto admin_user_opt = verify_admin_access(ctx, res);
        if (!admin_user_opt) return;

        std::string target_user_param = std::string(req->getParameter(0));
        auto target_user_res = user_service_->get_user_by_id(target_user_param);
        if (!target_user_res.has_value()) {
            send_json(res, "404 Not Found", {
                {"error", "NotFound"},
                {"message", "User not found"}
            });
            return;
        }

        std::string target_user_id = target_user_res->id;
        std::string target_username = target_user_res->username;

        size_t revoked_count = 0;
        if (session_manager_) {
            auto rev_res = session_manager_->revoke_all_user_sessions(target_user_id);
            if (rev_res.has_value()) {
                revoked_count = *rev_res;
            }
        } else {
            auto rev_res = user_service_->kill_sessions(target_user_id);
            if (rev_res.has_value()) {
                revoked_count = *rev_res;
            }
        }

        // Close all active WebSockets for this user across all document rooms
        close_user_sockets(target_user_id);

        audit_change(
            req->getHeader("user-agent"),
            "KILL_USER_SESSIONS",
            "/api/v1/admin/users/" + target_user_id + "/kill-sessions",
            "SUCCESS",
            *admin_user_opt,
            std::nullopt,
            {
                {"target_user_id", target_user_id},
                {"target_username", target_username},
                {"revoked_sessions_count", revoked_count}
            }
        );

        send_json(res, "200 OK", {
            {"status", "revoked"},
            {"user_id", target_user_id},
            {"username", target_username},
            {"revoked_sessions_count", revoked_count}
        });
    };

    app.post("/api/v1/admin/users/:id/kill-sessions", handle_kill_sessions);
    app.del("/api/v1/admin/users/:id/sessions", handle_kill_sessions);

    // GET /api/v1/admin/teams/:id/members
    app.get("/api/v1/admin/teams/:id/members", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        std::string team_id = std::string(req->getParameter(0));
        auto mem_res = team_service_->list_members(team_id);
        if (!mem_res.has_value()) {
            if (mem_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Team not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list members"}});
            }
            return;
        }
        nlohmann::json arr = nlohmann::json::array();
        for (const auto& m : *mem_res) {
            arr.push_back(m.to_json());
        }
        send_json(res, "200 OK", arr);
    });

    // POST /api/v1/admin/teams/:id/members
    app.post("/api/v1/admin/teams/:id/members", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        std::string team_id = std::string(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, ctx, team_id, verify_admin_access](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto user_opt = verify_admin_access(ctx, res);
            if (!user_opt) return;

            std::string user_identifier;
            std::string role = "member";
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("user_id") && json["user_id"].is_string()) {
                    user_identifier = json["user_id"].get<std::string>();
                } else if (json.contains("username") && json["username"].is_string()) {
                    user_identifier = json["username"].get<std::string>();
                }
                if (json.contains("role") && json["role"].is_string()) {
                    role = json["role"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (user_identifier.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Missing user_id or username"}});
                return;
            }

            auto add_res = team_service_->add_member(team_id, user_identifier, role);
            if (!add_res.has_value()) {
                if (add_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Team or user not found"}});
                } else if (add_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid role (must be 'member' or 'lead')"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to add member"}});
                }
                return;
            }
            send_json(res, "200 OK", {{"status", "member_added"}});
        });
    });

    // DELETE /api/v1/admin/teams/:id/members/:user_id
    app.del("/api/v1/admin/teams/:id/members/:user_id", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        std::string team_id = std::string(req->getParameter(0));
        std::string user_id = std::string(req->getParameter(1));

        auto rem_res = team_service_->remove_member(team_id, user_id);
        if (!rem_res.has_value()) {
            send_json(res, "404 Not Found", {{"error", "Membership not found"}});
            return;
        }
        send_json(res, "200 OK", {{"status", "member_removed"}});
    });

    // GET /api/v1/admin/teams/:id/parents
    app.get("/api/v1/admin/teams/:id/parents", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        std::string team_id = std::string(req->getParameter(0));
        auto p_res = team_service_->list_parents(team_id);
        if (!p_res.has_value()) {
            if (p_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Team not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list parent teams"}});
            }
            return;
        }
        nlohmann::json arr = nlohmann::json::array();
        for (const auto& p : *p_res) {
            arr.push_back(p.to_json());
        }
        send_json(res, "200 OK", arr);
    });

    // POST /api/v1/admin/teams/:id/parents
    app.post("/api/v1/admin/teams/:id/parents", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        std::string team_id = std::string(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, ctx, team_id, verify_admin_access](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto user_opt = verify_admin_access(ctx, res);
            if (!user_opt) return;

            std::string parent_identifier;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("parent_id") && json["parent_id"].is_string()) {
                    parent_identifier = json["parent_id"].get<std::string>();
                } else if (json.contains("parent_name") && json["parent_name"].is_string()) {
                    parent_identifier = json["parent_name"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (parent_identifier.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Missing parent_id or parent_name"}});
                return;
            }

            auto link_res = team_service_->add_parent(team_id, parent_identifier);
            if (!link_res.has_value()) {
                if (link_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Team or parent team not found"}});
                } else if (link_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Circular DAG inheritance or self-parenting detected"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to link parent team"}});
                }
                return;
            }
            send_json(res, "200 OK", {{"status", "parent_linked"}});
        });
    });

    // DELETE /api/v1/admin/teams/:id/parents/:parent_id
    app.del("/api/v1/admin/teams/:id/parents/:parent_id", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        std::string team_id = std::string(req->getParameter(0));
        std::string parent_id = std::string(req->getParameter(1));

        auto unlink_res = team_service_->remove_parent(team_id, parent_id);
        if (!unlink_res.has_value()) {
            send_json(res, "404 Not Found", {{"error", "Parent relationship not found"}});
            return;
        }
        send_json(res, "200 OK", {{"status", "parent_unlinked"}});
    });

    // GET /api/v1/admin/teams
    app.get("/api/v1/admin/teams", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        auto list_res = team_service_->list_teams();
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list teams"}});
            return;
        }
        nlohmann::json arr = nlohmann::json::array();
        for (const auto& t : *list_res) {
            arr.push_back(t.to_json());
        }
        send_json(res, "200 OK", arr);
    });

    // POST /api/v1/admin/teams
    app.post("/api/v1/admin/teams", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, ctx, verify_admin_access](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto user_opt = verify_admin_access(ctx, res);
            if (!user_opt) return;

            admin::CreateTeamRequest create_req;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("name") && json["name"].is_string()) {
                    create_req.name = json["name"].get<std::string>();
                }
                if (json.contains("description") && json["description"].is_string()) {
                    create_req.description = json["description"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            if (create_req.name.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Missing team name"}});
                return;
            }

            auto create_res = team_service_->create_team(create_req);
            if (!create_res.has_value()) {
                if (create_res.error() == ErrorCode::AlreadyExists) {
                    send_json(res, "409 Conflict", {{"error", "Team name already exists"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to create team"}});
                }
                return;
            }
            send_json(res, "201 Created", create_res->to_json());
        });
    });

    // GET /api/v1/admin/teams/:id
    app.get("/api/v1/admin/teams/:id", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        std::string team_id = std::string(req->getParameter(0));
        auto get_res = team_service_->get_team_by_id(team_id);
        if (!get_res.has_value()) {
            send_json(res, "404 Not Found", {{"error", "Team not found"}});
            return;
        }
        send_json(res, "200 OK", get_res->to_json());
    });

    // PUT /api/v1/admin/teams/:id
    app.put("/api/v1/admin/teams/:id", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        std::string team_id = std::string(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });

        res->onData([this, res, body, aborted, ctx, team_id, verify_admin_access](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;

            auto user_opt = verify_admin_access(ctx, res);
            if (!user_opt) return;

            admin::UpdateTeamRequest update_req;
            try {
                auto json = nlohmann::json::parse(*body);
                if (json.contains("name") && json["name"].is_string()) {
                    update_req.name = json["name"].get<std::string>();
                }
                if (json.contains("description") && json["description"].is_string()) {
                    update_req.description = json["description"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }

            auto upd_res = team_service_->update_team(team_id, update_req);
            if (!upd_res.has_value()) {
                if (upd_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Team not found"}});
                } else if (upd_res.error() == ErrorCode::AlreadyExists) {
                    send_json(res, "409 Conflict", {{"error", "Team name already exists"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to update team"}});
                }
                return;
            }
            send_json(res, "200 OK", upd_res->to_json());
        });
    });

    // DELETE /api/v1/admin/teams/:id
    app.del("/api/v1/admin/teams/:id", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        std::string team_id = std::string(req->getParameter(0));
        auto del_res = team_service_->delete_team(team_id);
        if (!del_res.has_value()) {
            send_json(res, "404 Not Found", {{"error", "Team not found"}});
            return;
        }
        send_json(res, "200 OK", {{"status", "deleted"}});
    });

    // =========================================================================
    // Admin Backup Coordination Barrier Endpoints (Step 7.2)
    // =========================================================================

    // POST /api/v1/admin/backup/prepare
    app.post("/api/v1/admin/backup/prepare", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        size_t flushed = prepare_backup();
        send_json(res, "200 OK", {
            {"status", "barrier_active"},
            {"rooms_flushed", flushed},
            {"barrier_active", true}
        });
    });

    // POST /api/v1/admin/backup/release
    app.post("/api/v1/admin/backup/release", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        release_backup();
        send_json(res, "200 OK", {
            {"status", "barrier_released"},
            {"barrier_active", false}
        });
    });

    // GET /api/v1/admin/backup/status
    app.get("/api/v1/admin/backup/status", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        send_json(res, "200 OK", {
            {"barrier_active", is_backup_barrier_active()}
        });
    });

    // =========================================================================
    // Admin Audit Logs Endpoint (Issue #30)
    // =========================================================================

    // GET /api/v1/admin/audit-logs
    app.get("/api/v1/admin/audit-logs", [this, get_auth_context, verify_admin_access](auto *res, auto *req) {
        auto ctx = get_auth_context(req);
        auto user_opt = verify_admin_access(ctx, res);
        if (!user_opt) return;

        if (!audit_service_) {
            send_json(res, "500 Internal Server Error", {{"error", "Audit service unavailable"}});
            return;
        }

        audit::AuditQuery q;
        std::string limit_str = std::string(req->getQuery("limit"));
        if (!limit_str.empty()) {
            try { q.limit = std::stoul(limit_str); } catch (...) {}
        }
        std::string offset_str = std::string(req->getQuery("offset"));
        if (!offset_str.empty()) {
            try { q.offset = std::stoul(offset_str); } catch (...) {}
        }
        std::string action_param = url_decode(req->getQuery("action"));
        if (!action_param.empty()) q.action = action_param;

        std::string doc_id_param = url_decode(req->getQuery("document_id"));
        if (!doc_id_param.empty()) q.document_id = doc_id_param;

        std::string user_id_param = url_decode(req->getQuery("user_id"));
        if (!user_id_param.empty()) q.user_id = user_id_param;

        std::string result_param = url_decode(req->getQuery("result"));
        if (!result_param.empty()) q.result = result_param;

        auto logs_res = audit_service_->query(q);
        if (!logs_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to query audit logs"}});
            return;
        }

        nlohmann::json arr = nlohmann::json::array();
        for (const auto& entry : logs_res.value()) {
            arr.push_back(entry.to_json());
        }
        send_json(res, "200 OK", arr);
    });

    // =========================================================================
    // Review Engine REST Endpoints & Opcode 0x02 Event Fanout (Step 3.4)
    // =========================================================================

    auto authenticate_user = [this, get_auth_context](auto* req, auto* res) -> std::optional<auth::UserIdentity> {
        auto ctx = get_auth_context(req);
        auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
        if (!auth_res.has_value() || !auth_res.value().has_value()) {
            send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
            return std::nullopt;
        }
        return auth_res.value();
    };

    // --- Threaded Comments ---

    // GET /api/v1/documents/:id/comments
    app.get("/api/v1/documents/:id/comments", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string doc_id = url_decode(req->getParameter(0));
        auto list_res = review_service_->list_comments(doc_id, *user);
        if (!list_res.has_value()) {
            if (list_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (list_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list comments"}});
            }
            return;
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& c : list_res.value()) {
            out.push_back(c.to_json());
        }
        send_json(res, "200 OK", out);
    });

    // POST /api/v1/documents/:id/comments
    app.post("/api/v1/documents/:id/comments", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string doc_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, doc_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            review::CreateCommentRequest req_data;
            try {
                auto j = nlohmann::json::parse(*body);
                req_data.content = j.value("content", "");
                if (j.contains("anchor") && j["anchor"].is_object()) {
                    req_data.anchor = j["anchor"];
                }
                if (j.contains("llm_model") && j["llm_model"].is_string()) {
                    req_data.llm_model = j["llm_model"].get<std::string>();
                } else if (j.contains("llm") && j["llm"].is_string()) {
                    req_data.llm_model = j["llm"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }
            if (!req_data.llm_model.has_value()) {
                std::string header_llm = ctx.lookup("x-llm-model");
                if (!header_llm.empty()) {
                    req_data.llm_model = std::move(header_llm);
                }
            }
            auto create_res = review_service_->create_comment(doc_id, *auth_res.value(), req_data);
            if (!create_res.has_value()) {
                if (create_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Forbidden: Comment access required"}});
                } else if (create_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document not found"}});
                } else {
                    send_json(res, "400 Bad Request", {{"error", "Failed to create comment"}});
                }
                return;
            }
            broadcast_review_event(doc_id, {
                {"event", "COMMENT_CREATED"},
                {"document_id", doc_id},
                {"comment", create_res.value().to_json()}
            });
            send_json(res, "201 Created", create_res.value().to_json());
        });
    });

    // POST /api/v1/comments/:id/replies
    app.post("/api/v1/comments/:id/replies", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string comment_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, comment_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            std::string content;
            std::optional<std::string> llm_model;
            try {
                auto j = nlohmann::json::parse(*body);
                content = j.value("content", "");
                if (j.contains("llm_model") && j["llm_model"].is_string()) {
                    llm_model = j["llm_model"].get<std::string>();
                } else if (j.contains("llm") && j["llm"].is_string()) {
                    llm_model = j["llm"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }
            if (!llm_model.has_value()) {
                std::string header_llm = ctx.lookup("x-llm-model");
                if (!header_llm.empty()) {
                    llm_model = std::move(header_llm);
                }
            }
            auto reply_res = review_service_->reply_comment(comment_id, *auth_res.value(), content, llm_model);
            if (!reply_res.has_value()) {
                if (reply_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Comment not found"}});
                } else if (reply_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Forbidden: Comment access required"}});
                } else {
                    send_json(res, "400 Bad Request", {{"error", "Failed to reply to comment"}});
                }
                return;
            }
            broadcast_review_event(reply_res.value().document_id, {
                {"event", "COMMENT_REPLIED"},
                {"document_id", reply_res.value().document_id},
                {"parent_id", comment_id},
                {"comment", reply_res.value().to_json()}
            });
            send_json(res, "201 Created", reply_res.value().to_json());
        });
    });

    // PATCH /api/v1/comments/:id/status
    app.patch("/api/v1/comments/:id/status", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string comment_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, comment_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            std::string status = "RESOLVED";
            try {
                auto j = nlohmann::json::parse(*body);
                status = j.value("status", "RESOLVED");
            } catch (...) {}
            auto update_res = review_service_->update_comment_status(comment_id, *auth_res.value(), status);
            if (!update_res.has_value()) {
                if (update_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Comment not found"}});
                } else if (update_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Forbidden: Edit access or author required"}});
                } else {
                    send_json(res, "400 Bad Request", {{"error", "Failed to update comment status"}});
                }
                return;
            }
            broadcast_review_event(update_res.value().document_id, {
                {"event", "COMMENT_STATUS_CHANGED"},
                {"document_id", update_res.value().document_id},
                {"comment_id", comment_id},
                {"status", status}
            });
            send_json(res, "200 OK", update_res.value().to_json());
        });
    });

    // PATCH /api/v1/comments/:id
    app.patch("/api/v1/comments/:id", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string comment_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, comment_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            std::string content;
            try {
                auto j = nlohmann::json::parse(*body);
                content = j.value("content", "");
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }
            if (content.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Content cannot be empty"}});
                return;
            }
            auto update_res = review_service_->update_comment_content(comment_id, *auth_res.value(), content);
            if (!update_res.has_value()) {
                if (update_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Comment not found"}});
                } else if (update_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Forbidden: Edit access or author required"}});
                } else {
                    send_json(res, "400 Bad Request", {{"error", "Failed to update comment"}});
                }
                return;
            }
            broadcast_review_event(update_res.value().document_id, {
                {"event", "COMMENT_UPDATED"},
                {"document_id", update_res.value().document_id},
                {"comment", update_res.value().to_json()}
            });
            send_json(res, "200 OK", update_res.value().to_json());
        });
    });

    // DELETE /api/v1/comments/:id
    app.del("/api/v1/comments/:id", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string comment_id = url_decode(req->getParameter(0));
        std::string user_agent = std::string(req->getHeader("user-agent"));

        auto del_res = review_service_->delete_comment(comment_id, *user);
        if (!del_res.has_value()) {
            if (del_res.error() == ErrorCode::NotFound) {
                audit_change(user_agent, "DELETE_COMMENT", "", "NOT_FOUND", *user, std::nullopt, {{"comment_id", comment_id}});
                send_json(res, "404 Not Found", {{"error", "Comment not found"}});
            } else if (del_res.error() == ErrorCode::PermissionDenied) {
                audit_change(user_agent, "DELETE_COMMENT", "", "DENIED", *user, std::nullopt, {{"comment_id", comment_id}});
                send_json(res, "403 Forbidden", {{"error", "Forbidden: Edit access or author required"}});
            } else {
                audit_change(user_agent, "DELETE_COMMENT", "", "ERROR", *user, std::nullopt, {{"comment_id", comment_id}});
                send_json(res, "500 Internal Server Error", {{"error", "Failed to delete comment"}});
            }
            return;
        }

        const auto& deleted_comment = del_res.value();
        audit_change(
            user_agent,
            "DELETE_COMMENT",
            deleted_comment.document_path,
            "SUCCESS",
            *user,
            deleted_comment.document_id,
            {
                {"comment_id", comment_id},
                {"author_id", deleted_comment.author.id},
                {"author_username", deleted_comment.author.username},
                {"author_display_name", deleted_comment.author.display_name},
                {"content", deleted_comment.content},
                {"parent_id", deleted_comment.parent_id.has_value() ? nlohmann::json(*deleted_comment.parent_id) : nlohmann::json(nullptr)}
            }
        );

        broadcast_review_event(deleted_comment.document_id, {
            {"event", "COMMENT_DELETED"},
            {"document_id", deleted_comment.document_id},
            {"comment_id", comment_id}
        });
        send_json(res, "200 OK", {{"status", "deleted"}});
    });

    // POST /api/v1/comments/:id/archive
    app.post("/api/v1/comments/:id/archive", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string comment_id = url_decode(req->getParameter(0));
        auto arch_res = review_service_->archive_comment(comment_id, *user);
        if (!arch_res.has_value()) {
            if (arch_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Comment not found"}});
            } else if (arch_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden: Edit access or author required"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to archive comment"}});
            }
            return;
        }
        broadcast_review_event(arch_res.value().document_id, {
            {"event", "COMMENT_ARCHIVED"},
            {"document_id", arch_res.value().document_id},
            {"comment_id", comment_id},
            {"data", arch_res.value().to_json()}
        });
        send_json(res, "200 OK", arch_res.value().to_json());
    });

    // --- Inline Suggestions ---

    // GET /api/v1/documents/:id/suggestions
    app.get("/api/v1/documents/:id/suggestions", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string doc_id = url_decode(req->getParameter(0));
        std::string status_param = std::string(req->getQuery("status"));
        auto list_res = review_service_->list_suggestions(doc_id, *user, status_param);
        if (!list_res.has_value()) {
            if (list_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (list_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list suggestions"}});
            }
            return;
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& s : list_res.value()) {
            out.push_back(s.to_json());
        }
        send_json(res, "200 OK", out);
    });

    // POST /api/v1/documents/:id/suggestions
    app.post("/api/v1/documents/:id/suggestions", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string doc_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, doc_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            review::CreateSuggestionRequest req_data;
            try {
                auto j = nlohmann::json::parse(*body);
                req_data.original_text = j.value("original_text", "");
                req_data.suggested_text = j.value("suggested_text", "");
                if (j.contains("anchor") && j["anchor"].is_object()) {
                    req_data.anchor = j["anchor"];
                }
                if (j.contains("llm_model") && j["llm_model"].is_string()) {
                    req_data.llm_model = j["llm_model"].get<std::string>();
                } else if (j.contains("llm") && j["llm"].is_string()) {
                    req_data.llm_model = j["llm"].get<std::string>();
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }
            if (!req_data.llm_model.has_value()) {
                std::string header_llm = ctx.lookup("x-llm-model");
                if (!header_llm.empty()) {
                    req_data.llm_model = std::move(header_llm);
                }
            }
            auto sug_res = review_service_->create_suggestion(doc_id, *auth_res.value(), req_data);
            if (!sug_res.has_value()) {
                if (sug_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Forbidden: Comment access required"}});
                } else if (sug_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document not found"}});
                } else {
                    send_json(res, "400 Bad Request", {{"error", "Failed to create suggestion"}});
                }
                return;
            }
            broadcast_review_event(doc_id, {
                {"event", "SUGGESTION_CREATED"},
                {"document_id", doc_id},
                {"suggestion", sug_res.value().to_json()}
            });
            send_json(res, "201 Created", sug_res.value().to_json());
        });
    });

    // POST /api/v1/suggestions/:id/accept
    app.post("/api/v1/suggestions/:id/accept", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string suggestion_id = url_decode(req->getParameter(0));
        auto accept_res = review_service_->accept_suggestion(
            suggestion_id,
            *user,
            room_manager_,
            [this](const std::string& did, std::span<const uint8_t> delta) {
                std::string update_msg;
                update_msg.reserve(2 + delta.size());
                update_msg.push_back('\x00');
                update_msg.push_back('\x03'); // SyncUpdate delta
                update_msg.append(reinterpret_cast<const char*>(delta.data()), delta.size());
                broadcast_to_room(did, update_msg, true);
            }
        );
        if (!accept_res.has_value()) {
            if (accept_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Suggestion not found"}});
            } else if (accept_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden: Edit access required to accept suggestions"}});
            } else {
                send_json(res, "400 Bad Request", {{"error", "Cannot accept suggestion"}});
            }
            return;
        }
        broadcast_review_event(accept_res.value().document_id, {
            {"event", "SUGGESTION_ACCEPTED"},
            {"document_id", accept_res.value().document_id},
            {"suggestion", accept_res.value().to_json()}
        });
        send_json(res, "200 OK", accept_res.value().to_json());
    });

    // POST /api/v1/suggestions/:id/reject
    app.post("/api/v1/suggestions/:id/reject", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string suggestion_id = url_decode(req->getParameter(0));
        auto rej_res = review_service_->reject_suggestion(suggestion_id, *user);
        if (!rej_res.has_value()) {
            if (rej_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Suggestion not found"}});
            } else if (rej_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden: Edit access or author required"}});
            } else {
                send_json(res, "400 Bad Request", {{"error", "Cannot reject suggestion"}});
            }
            return;
        }
        broadcast_review_event(rej_res.value().document_id, {
            {"event", "SUGGESTION_REJECTED"},
            {"document_id", rej_res.value().document_id},
            {"suggestion_id", suggestion_id}
        });
        send_json(res, "200 OK", rej_res.value().to_json());
    });

    // POST /api/v1/suggestions/:id/archive
    app.post("/api/v1/suggestions/:id/archive", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string suggestion_id = url_decode(req->getParameter(0));
        auto arch_res = review_service_->archive_suggestion(suggestion_id, *user);
        if (!arch_res.has_value()) {
            if (arch_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Suggestion not found"}});
            } else if (arch_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden: Edit access or author required"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to archive suggestion"}});
            }
            return;
        }
        broadcast_review_event(arch_res.value().document_id, {
            {"event", "SUGGESTION_ARCHIVED"},
            {"document_id", arch_res.value().document_id},
            {"suggestion_id", suggestion_id},
            {"data", arch_res.value().to_json()}
        });
        send_json(res, "200 OK", arch_res.value().to_json());
    });

    // --- Action Item Tasks ---

    // GET /api/v1/documents/:id/tasks
    app.get("/api/v1/documents/:id/tasks", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string doc_id = url_decode(req->getParameter(0));
        auto list_res = review_service_->list_tasks(doc_id, *user);
        if (!list_res.has_value()) {
            if (list_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else if (list_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list tasks"}});
            }
            return;
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& t : list_res.value()) {
            out.push_back(t.to_json());
        }
        send_json(res, "200 OK", out);
    });

    // POST /api/v1/documents/:id/tasks
    app.post("/api/v1/documents/:id/tasks", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string doc_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, doc_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            review::CreateTaskRequest req_data;
            try {
                auto j = nlohmann::json::parse(*body);
                req_data.description = j.value("description", "");
                if (j.contains("comment_id") && j["comment_id"].is_string()) {
                    req_data.comment_id = j["comment_id"];
                }
                if (j.contains("assignee_id") && j["assignee_id"].is_string()) {
                    req_data.assignee_id = j["assignee_id"];
                }
                if (j.contains("due_date") && j["due_date"].is_string()) {
                    req_data.due_date = j["due_date"];
                }
            } catch (...) {
                send_json(res, "400 Bad Request", {{"error", "Invalid JSON payload"}});
                return;
            }
            auto task_res = review_service_->create_task(doc_id, *auth_res.value(), req_data);
            if (!task_res.has_value()) {
                if (task_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Forbidden: Comment access required"}});
                } else if (task_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document not found"}});
                } else {
                    send_json(res, "400 Bad Request", {{"error", "Failed to create task"}});
                }
                return;
            }
            broadcast_review_event(doc_id, {
                {"event", "TASK_CREATED"},
                {"document_id", doc_id},
                {"task", task_res.value().to_json()}
            });
            send_json(res, "201 Created", task_res.value().to_json());
        });
    });

    // PATCH /api/v1/tasks/:id
    app.patch("/api/v1/tasks/:id", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string task_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, task_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            review::UpdateTaskRequest update_req;
            try {
                auto j = nlohmann::json::parse(*body);
                if (j.contains("is_completed") && !j["is_completed"].is_null()) {
                    update_req.is_completed = j["is_completed"].get<bool>();
                }
                if (j.contains("description") && !j["description"].is_null()) {
                    update_req.description = j["description"].get<std::string>();
                }
                if (j.contains("assignee_id")) {
                    if (j["assignee_id"].is_null()) {
                        update_req.assignee_id = "";
                    } else {
                        update_req.assignee_id = j["assignee_id"].get<std::string>();
                    }
                }
                if (j.contains("due_date")) {
                    if (j["due_date"].is_null()) {
                        update_req.due_date = "";
                    } else {
                        update_req.due_date = j["due_date"].get<std::string>();
                    }
                }
            } catch (...) {}
            auto task_res = review_service_->update_task(
                task_id,
                *auth_res.value(),
                update_req,
                room_manager_,
                [this](const std::string& did, std::span<const uint8_t> delta) {
                    std::string update_msg;
                    update_msg.reserve(2 + delta.size());
                    update_msg.push_back('\x00');
                    update_msg.push_back('\x03'); // SyncUpdate delta
                    update_msg.append(reinterpret_cast<const char*>(delta.data()), delta.size());
                    broadcast_to_room(did, update_msg, true);
                }
            );
            if (!task_res.has_value()) {
                if (task_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Task not found"}});
                } else if (task_res.error() == ErrorCode::PermissionDenied) {
                    send_json(res, "403 Forbidden", {{"error", "Forbidden: Comment access required"}});
                } else {
                    send_json(res, "400 Bad Request", {{"error", "Failed to update task"}});
                }
                return;
            }
            broadcast_review_event(task_res.value().document_id, {
                {"event", "TASK_UPDATED"},
                {"document_id", task_res.value().document_id},
                {"task", task_res.value().to_json()}
            });
            send_json(res, "200 OK", task_res.value().to_json());
        });
    });

    // GET /api/v1/tasks (Centralized Task Dashboard)
    app.get("/api/v1/tasks", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string completed_str = std::string(req->getQuery("completed"));
        std::optional<bool> completed_filter = std::nullopt;
        if (completed_str == "true") completed_filter = true;
        else if (completed_str == "false") completed_filter = false;

        std::string assigned_str = std::string(req->getQuery("assigned_to_me"));
        bool assigned_to_me_only = (assigned_str == "true" || assigned_str == "1");

        auto list_res = review_service_->list_all_tasks(*user, completed_filter, assigned_to_me_only);
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list tasks"}});
            return;
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& t : list_res.value()) {
            out.push_back(t.to_json());
        }
        send_json(res, "200 OK", out);
    });

    // DELETE /api/v1/tasks/:id
    app.del("/api/v1/tasks/:id", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string task_id = url_decode(req->getParameter(0));
        auto del_res = review_service_->delete_task(task_id, *user);
        if (!del_res.has_value()) {
            if (del_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Task not found"}});
            } else if (del_res.error() == ErrorCode::PermissionDenied) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden: Edit access required"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to delete task"}});
            }
            return;
        }
        send_json(res, "200 OK", {{"status", "deleted"}});
    });

    // =========================================================================
    // Participated Comments REST Endpoints
    // =========================================================================

    // GET /api/v1/comments (Centralized Participated Comments Dashboard)
    app.get("/api/v1/comments", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string status = std::string(req->getQuery("status"));
        if (status.empty()) status = "active";

        auto list_res = review_service_->list_participated_comments(*user, status);
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list comments"}});
            return;
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& c : list_res.value()) {
            out.push_back(c.to_json());
        }
        send_json(res, "200 OK", out);
    });

    // GET /api/v1/comments/count (Unacknowledged closed comments count)
    app.get("/api/v1/comments/count", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        auto count_res = review_service_->get_unacknowledged_comments_count(*user);
        if (!count_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to get unacknowledged comments count"}});
            return;
        }
        send_json(res, "200 OK", {{"unacknowledged_count", count_res.value()}});
    });

    // POST /api/v1/comments/ack-all
    app.post("/api/v1/comments/ack-all", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;

        auto ack_res = review_service_->acknowledge_all_comments(*user);
        if (!ack_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to acknowledge comments"}});
            return;
        }
        send_json(res, "200 OK", {{"status", "acknowledged"}, {"count", ack_res.value()}});
    });

    // POST /api/v1/comments/:id/ack and PATCH /api/v1/comments/:id/ack
    auto handle_ack_comment = [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;

        std::string comment_id = url_decode(req->getParameter(0));
        auto ack_res = review_service_->acknowledge_comment(comment_id, *user);
        if (!ack_res.has_value()) {
            if (ack_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Comment not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to acknowledge comment"}});
            }
            return;
        }
        send_json(res, "200 OK", {{"status", "acknowledged"}});
    };
    app.post("/api/v1/comments/:id/ack", handle_ack_comment);
    app.patch("/api/v1/comments/:id/ack", handle_ack_comment);

    // =========================================================================
    // Suggestions Dashboard REST Endpoints
    // =========================================================================

    // GET /api/v1/suggestions (Centralized Suggestions Dashboard)
    app.get("/api/v1/suggestions", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string status = std::string(req->getQuery("status"));
        if (status.empty()) status = "active";

        auto list_res = review_service_->list_all_suggestions(*user, status);
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list suggestions"}});
            return;
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& s : list_res.value()) {
            out.push_back(s.to_json());
        }
        send_json(res, "200 OK", out);
    });

    // GET /api/v1/suggestions/count (Unacknowledged suggestions count)
    app.get("/api/v1/suggestions/count", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        auto count_res = review_service_->get_unacknowledged_suggestions_count(*user);
        if (!count_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to get unacknowledged suggestions count"}});
            return;
        }
        send_json(res, "200 OK", {{"unacknowledged_count", count_res.value()}});
    });

    // POST /api/v1/suggestions/ack-all
    app.post("/api/v1/suggestions/ack-all", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;

        auto ack_res = review_service_->acknowledge_all_suggestions(*user);
        if (!ack_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to acknowledge suggestions"}});
            return;
        }
        send_json(res, "200 OK", {{"status", "acknowledged"}, {"count", ack_res.value()}});
    });

    // POST /api/v1/suggestions/:id/ack and PATCH /api/v1/suggestions/:id/ack
    auto handle_ack_suggestion = [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;

        std::string suggestion_id = url_decode(req->getParameter(0));
        auto ack_res = review_service_->acknowledge_suggestion(suggestion_id, *user);
        if (!ack_res.has_value()) {
            if (ack_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Suggestion not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to acknowledge suggestion"}});
            }
            return;
        }
        send_json(res, "200 OK", {{"status", "acknowledged"}});
    };
    app.post("/api/v1/suggestions/:id/ack", handle_ack_suggestion);
    app.patch("/api/v1/suggestions/:id/ack", handle_ack_suggestion);

    // =========================================================================
    // Document Mentions REST Endpoints
    // =========================================================================

    // GET /api/v1/mentions/count
    app.get("/api/v1/mentions/count", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;

        auto count_res = document_service_->get_unread_mentions_count(user->user_id);
        if (!count_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to retrieve unread mentions count"}});
            return;
        }

        send_json(res, "200 OK", {{"unread_count", count_res.value()}});
    });

    // GET /api/v1/mentions
    app.get("/api/v1/mentions", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;

        std::string status_param = std::string(req->getQuery("status"));
        if (status_param.empty()) status_param = "UNREAD";

        std::string limit_param = std::string(req->getQuery("limit"));
        size_t limit = 50;
        if (!limit_param.empty()) {
            try { limit = std::stoul(limit_param); } catch (...) {}
        }

        std::string offset_param = std::string(req->getQuery("offset"));
        size_t offset = 0;
        if (!offset_param.empty()) {
            try { offset = std::stoul(offset_param); } catch (...) {}
        }

        auto list_res = document_service_->list_mentions(user->user_id, status_param, limit, offset);
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list mentions"}});
            return;
        }

        send_json(res, "200 OK", list_res.value().to_json());
    });

    // POST /api/v1/mentions/ack-all
    app.post("/api/v1/mentions/ack-all", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;

        auto ack_res = document_service_->acknowledge_all_mentions(user->user_id);
        if (!ack_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to acknowledge mentions"}});
            return;
        }

        send_json(res, "200 OK", {{"status", "acknowledged"}, {"count", ack_res.value()}});
    });

    // PATCH /api/v1/mentions/:id/ack and POST /api/v1/mentions/:id/ack
    auto handle_ack_mention = [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;

        std::string mention_id = url_decode(req->getParameter(0));
        auto ack_res = document_service_->acknowledge_mention(mention_id, user->user_id);
        if (!ack_res.has_value()) {
            if (ack_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Mention not found"}});
            } else if (ack_res.error() == ErrorCode::InvalidArgument) {
                send_json(res, "400 Bad Request", {{"error", "Invalid mention ID"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to acknowledge mention"}});
            }
            return;
        }

        send_json(res, "200 OK", {{"status", "acknowledged"}});
    };

    app.patch("/api/v1/mentions/:id/ack", handle_ack_mention);
    app.post("/api/v1/mentions/:id/ack", handle_ack_mention);

    // GET /api/v1/users/mention-candidates
    app.get("/api/v1/users/mention-candidates", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;

        std::string q = url_decode(req->getQuery("q"));
        auto cand_res = document_service_->get_mention_candidates(q);
        if (!cand_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to fetch mention candidates"}});
            return;
        }

        send_json(res, "200 OK", cand_res.value());
    });

    // =========================================================================
    // Document Tags REST Endpoints
    // =========================================================================

    // GET /api/v1/tags
    app.get("/api/v1/tags", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;

        std::string q = url_decode(req->getQuery("q"));
        auto tags_res = document_service_->list_tags(*user, q);
        if (!tags_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list tags"}});
            return;
        }

        nlohmann::json out = nlohmann::json::array();
        for (const auto& t : tags_res.value()) {
            out.push_back(t.to_json());
        }
        send_json(res, "200 OK", out);
    });

    // GET /api/v1/tags/documents
    app.get("/api/v1/tags/documents", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;

        std::string tag = url_decode(req->getQuery("tag"));
        if (tag.empty()) {
            send_json(res, "400 Bad Request", {{"error", "Missing required query parameter 'tag'"}});
            return;
        }

        auto docs_res = document_service_->get_tag_documents(*user, tag);
        if (!docs_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to fetch documents for tag"}});
            return;
        }

        send_json(res, "200 OK", docs_res.value().to_json());
    });

    // =========================================================================
    // Dialog & Local Agent Management REST Endpoints
    // =========================================================================

    auto handle_list_dialogs = [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        auto list_res = dialog_service_->list_dialogs(user->user_id);
        if (!list_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list dialogs"}});
            return;
        }
        std::unordered_map<std::string, dialog::ActivePromptInfo> pending_map;
        if (agent_manager_) {
            pending_map = agent_manager_->get_user_pending_prompts(user->user_id);
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& d : list_res.value()) {
            auto j = d.to_json();
            auto pit = pending_map.find(d.id);
            if (pit != pending_map.end()) {
                j["is_generating"] = true;
                j["generating_started_at"] = pit->second.started_at_ms;
            } else {
                j["is_generating"] = false;
                j["generating_started_at"] = nullptr;
            }
            out.push_back(std::move(j));
        }
        send_json(res, "200 OK", out);
    };

    app.get("/api/v1/dialogs", handle_list_dialogs);
    app.get("/api/v1/workspaces/dialogs", handle_list_dialogs);

    auto handle_create_dialog = [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            const auto& user = auth_res.value().value();
            std::string title = "New Dialog";
            if (!body->empty()) {
                try {
                    auto j = nlohmann::json::parse(*body);
                    if (j.contains("title") && j["title"].is_string()) {
                        title = j["title"].get<std::string>();
                    }
                } catch (...) {}
            }
            auto create_res = dialog_service_->create_dialog(user.user_id, title);
            if (!create_res.has_value()) {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to create dialog"}});
                return;
            }
            send_json(res, "201 Created", create_res.value().to_json());
        });
    };

    app.post("/api/v1/dialogs", handle_create_dialog);
    app.post("/api/v1/workspaces/dialogs", handle_create_dialog);

    app.get("/api/v1/dialogs/:id", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string dialog_id = url_decode(req->getParameter(0));
        auto get_res = dialog_service_->get_dialog(user->user_id, dialog_id);
        if (!get_res.has_value()) {
            if (get_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Dialog not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to fetch dialog"}});
            }
            return;
        }
        auto out_json = get_res.value().to_json();
        if (agent_manager_) {
            auto pending_info = agent_manager_->get_pending_prompt_info(dialog_id);
            if (pending_info.has_value()) {
                out_json["is_generating"] = true;
                out_json["generating_started_at"] = pending_info->started_at_ms;
            } else {
                out_json["is_generating"] = false;
                out_json["generating_started_at"] = nullptr;
            }
        }
        send_json(res, "200 OK", out_json);
    });

    app.patch("/api/v1/dialogs/:id", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string dialog_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, dialog_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            const auto& user = auth_res.value().value();
            std::string title;
            try {
                auto j = nlohmann::json::parse(*body);
                if (j.contains("title") && j["title"].is_string()) {
                    title = j["title"].get<std::string>();
                }
            } catch (...) {}
            if (title.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Title cannot be empty"}});
                return;
            }
            auto upd_res = dialog_service_->update_dialog(user.user_id, dialog_id, title);
            if (!upd_res.has_value()) {
                if (upd_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Dialog not found"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to update dialog"}});
                }
                return;
            }
            send_json(res, "200 OK", upd_res.value().to_json());
        });
    });

    app.del("/api/v1/dialogs/:id", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string dialog_id = url_decode(req->getParameter(0));
        auto del_res = dialog_service_->delete_dialog(user->user_id, dialog_id);
        if (!del_res.has_value()) {
            if (del_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Dialog not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to delete dialog"}});
            }
            return;
        }
        if (agent_manager_) {
            agent_manager_->track_prompt_completed(dialog_id);
            agent_manager_->clear_dialog_events(dialog_id);
        }
        send_json(res, "200 OK", {{"status", "deleted"}});
    });

    // --- Dialog Message History ---

    app.get("/api/v1/dialogs/:id/messages", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string dialog_id = url_decode(req->getParameter(0));
        size_t limit = 200;
        std::string limit_str = std::string(req->getQuery("limit"));
        if (!limit_str.empty()) {
            try {
                limit = std::stoul(limit_str);
            } catch (...) {}
        }
        std::string before_id = url_decode(std::string(req->getQuery("before_id")));
        if (before_id.empty()) {
            before_id = url_decode(std::string(req->getQuery("before")));
        }
        auto list_res = dialog_service_->list_messages(user->user_id, dialog_id, limit, before_id);
        if (!list_res.has_value()) {
            if (list_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Dialog or message not found"}});
            } else if (list_res.error() == ErrorCode::InvalidArgument) {
                send_json(res, "400 Bad Request", {{"error", "Invalid dialog or message ID"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to list messages"}});
            }
            return;
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& m : list_res.value()) {
            out.push_back(m.to_json());
        }
        send_json(res, "200 OK", out);
    });

    app.post("/api/v1/dialogs/:id/messages", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string dialog_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, dialog_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            const auto& user = auth_res.value().value();
            std::string role = "user";
            std::string content;
            std::string requested_model;
            nlohmann::json context_snapshot = nlohmann::json::object();
            try {
                auto j = nlohmann::json::parse(*body);
                if (j.contains("role") && j["role"].is_string()) {
                    role = j["role"].get<std::string>();
                }
                if (j.contains("content") && j["content"].is_string()) {
                    content = j["content"].get<std::string>();
                }
                if (j.contains("context_snapshot") && j["context_snapshot"].is_object()) {
                    context_snapshot = j["context_snapshot"];
                }
                if (j.contains("model") && j["model"].is_string()) {
                    requested_model = j["model"].get<std::string>();
                } else if (context_snapshot.contains("model") && context_snapshot["model"].is_string()) {
                    requested_model = context_snapshot["model"].get<std::string>();
                }
            } catch (...) {}

            if (content.empty()) {
                send_json(res, "400 Bad Request", {{"error", "Message content cannot be empty"}});
                return;
            }

            auto add_res = dialog_service_->add_message(user.user_id, dialog_id, role, content, context_snapshot);
            if (!add_res.has_value()) {
                if (add_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Dialog not found"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to add message"}});
                }
                return;
            }

            bool agent_online = agent_manager_ && agent_manager_->is_agent_online(user.user_id);
            int64_t started_at_ms = 0;
            if (role == "user" && agent_online) {
                started_at_ms = agent_manager_->track_prompt_started(user.user_id, dialog_id);
                auto hist_res = dialog_service_->list_messages(user.user_id, dialog_id, 21);
                nlohmann::json hist_arr = nlohmann::json::array();
                if (hist_res.has_value()) {
                    for (const auto& m : hist_res.value()) {
                        if (m.id == add_res.value().id) continue;
                        hist_arr.push_back({
                            {"role", m.role},
                            {"content", m.content}
                        });
                    }
                }
                nlohmann::json prompt_req = {
                    {"type", "prompt_request"},
                    {"dialog_id", dialog_id},
                    {"message_id", add_res.value().id},
                    {"prompt", content},
                    {"dialog_history", hist_arr},
                    {"context", context_snapshot}
                };
                if (!requested_model.empty()) {
                    prompt_req["model"] = requested_model;
                }
                agent_manager_->send_to_agent(user.user_id, prompt_req.dump());
            }

            auto out = add_res.value().to_json();
            out["agent_dispatched"] = agent_online;
            if (started_at_ms > 0) {
                out["generating_started_at"] = started_at_ms;
            }
            if (agent_manager_) {
                nlohmann::json user_event = {
                    {"type", "user_message"},
                    {"dialog_id", dialog_id},
                    {"message", out}
                };
                agent_manager_->send_to_dialog(dialog_id, user_event.dump());

                nlohmann::json status_evt = {
                    {"type", "dialog_status"},
                    {"dialog_id", dialog_id},
                    {"is_generating", role == "user" && agent_online},
                    {"generating_started_at", started_at_ms > 0 ? nlohmann::json(started_at_ms) : nlohmann::json(nullptr)},
                    {"last_message_id", add_res.value().id},
                    {"last_message_role", role},
                    {"last_message_at", add_res.value().created_at}
                };
                agent_manager_->send_to_user(user.user_id, status_evt.dump());
            }
            send_json(res, "201 Created", out);
        });
    });

    app.post("/api/v1/dialogs/:id/truncate", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string dialog_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, dialog_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            const auto& user = auth_res.value().value();
            std::string message_id;
            bool inclusive = false;
            try {
                auto j = nlohmann::json::parse(*body);
                if (j.contains("message_id") && j["message_id"].is_string()) {
                    message_id = j["message_id"].get<std::string>();
                }
                if (j.contains("inclusive") && j["inclusive"].is_boolean()) {
                    inclusive = j["inclusive"].get<bool>();
                }
            } catch (...) {}

            if (message_id.empty()) {
                send_json(res, "400 Bad Request", {{"error", "message_id is required"}});
                return;
            }

            auto trunc_res = dialog_service_->truncate_dialog(user.user_id, dialog_id, message_id, inclusive);
            if (!trunc_res.has_value()) {
                if (trunc_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Dialog or message not found"}});
                } else if (trunc_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid dialog or message ID"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to truncate dialog"}});
                }
                return;
            }

            nlohmann::json msgs_arr = nlohmann::json::array();
            for (const auto& m : trunc_res.value()) {
                msgs_arr.push_back(m.to_json());
            }

            if (agent_manager_) {
                agent_manager_->clear_dialog_events(dialog_id);
                nlohmann::json trunc_event = {
                    {"type", "dialog_truncated"},
                    {"dialog_id", dialog_id},
                    {"target_message_id", message_id},
                    {"inclusive", inclusive}
                };
                agent_manager_->send_to_dialog(dialog_id, trunc_event.dump());
            }

            send_json(res, "200 OK", {
                {"status", "truncated"},
                {"dialog_id", dialog_id},
                {"remaining_count", trunc_res.value().size()},
                {"messages", msgs_arr}
            });
        });
    });

    app.post("/api/v1/dialogs/:id/fork", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string source_dialog_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, source_dialog_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            const auto& user = auth_res.value().value();
            std::optional<std::string> up_to_message_id;
            std::string title;
            if (!body->empty()) {
                try {
                    auto j = nlohmann::json::parse(*body);
                    if (j.contains("up_to_message_id") && j["up_to_message_id"].is_string()) {
                        std::string up_to = j["up_to_message_id"].get<std::string>();
                        if (!up_to.empty()) up_to_message_id = up_to;
                    }
                    if (j.contains("title") && j["title"].is_string()) {
                        title = j["title"].get<std::string>();
                    }
                } catch (...) {}
            }

            auto fork_res = dialog_service_->fork_dialog(user.user_id, source_dialog_id, up_to_message_id, title);
            if (!fork_res.has_value()) {
                if (fork_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Source dialog or target message not found"}});
                } else if (fork_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid dialog or message ID"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to fork dialog"}});
                }
                return;
            }

            send_json(res, "201 Created", fork_res.value().to_json());
        });
    });

    app.post("/api/v1/dialogs/:id/stop", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string dialog_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, dialog_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            const auto& user = auth_res.value().value();

            auto dlg_res = dialog_service_->get_dialog(user.user_id, dialog_id);
            if (!dlg_res.has_value()) {
                send_json(res, "404 Not Found", {{"error", "Dialog not found"}});
                return;
            }

            if (agent_manager_) {
                agent_manager_->track_prompt_completed(dialog_id);
                nlohmann::json stop_req = {
                    {"type", "stop_prompt"},
                    {"dialog_id", dialog_id}
                };
                agent_manager_->send_to_agent(user.user_id, stop_req.dump());

                nlohmann::json stop_evt = {
                    {"type", "prompt_stopped"},
                    {"dialog_id", dialog_id}
                };
                agent_manager_->send_to_dialog(dialog_id, stop_evt.dump());

                nlohmann::json activity_evt = {
                    {"type", "dialog_activity"},
                    {"dialog_id", dialog_id},
                    {"event", "prompt_stopped"},
                    {"is_generating", false}
                };
                agent_manager_->send_to_user(user.user_id, activity_evt.dump());
            }

            send_json(res, "200 OK", {
                {"status", "stopped"},
                {"dialog_id", dialog_id}
            });
        });
    });

    // --- Document Association Preferences ---

    app.get("/api/v1/documents/:id/dialog", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string doc_id = url_decode(req->getParameter(0));

        // Evaluate read access to document
        auto access_res = evaluate_access(*user, doc_id, "");
        if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
            send_json(res, "403 Forbidden", {{"error", "Forbidden: Read access required"}});
            return;
        }

        auto pref_res = dialog_service_->get_document_dialog(user->user_id, doc_id);
        if (!pref_res.has_value()) {
            if (pref_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Document not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to get document dialog"}});
            }
            return;
        }

        nlohmann::json out = {
            {"document_id", doc_id},
            {"last_dialog_id", pref_res.value().has_value() ? nlohmann::json(*pref_res.value()) : nlohmann::json(nullptr)}
        };
        send_json(res, "200 OK", out);
    });

    app.put("/api/v1/documents/:id/dialog", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        std::string doc_id = url_decode(req->getParameter(0));
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, doc_id, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            const auto& user = auth_res.value().value();

            auto access_res = evaluate_access(user, doc_id, "");
            if (!access_res.has_value() || access_res.value() < db::AccessLevel::Read) {
                send_json(res, "403 Forbidden", {{"error", "Forbidden: Read access required"}});
                return;
            }

            std::string dialog_id;
            try {
                auto j = nlohmann::json::parse(*body);
                if (j.contains("dialog_id") && j["dialog_id"].is_string()) {
                    dialog_id = j["dialog_id"].get<std::string>();
                }
            } catch (...) {}

            auto set_res = dialog_service_->set_document_dialog(user.user_id, doc_id, dialog_id);
            if (!set_res.has_value()) {
                if (set_res.error() == ErrorCode::NotFound) {
                    send_json(res, "404 Not Found", {{"error", "Document or dialog not found"}});
                } else if (set_res.error() == ErrorCode::InvalidArgument) {
                    send_json(res, "400 Bad Request", {{"error", "Invalid dialog ID"}});
                } else {
                    send_json(res, "500 Internal Server Error", {{"error", "Failed to update document dialog"}});
                }
                return;
            }

            nlohmann::json out = {
                {"status", "updated"},
                {"document_id", doc_id},
                {"last_dialog_id", dialog_id.empty() ? nlohmann::json(nullptr) : nlohmann::json(dialog_id)}
            };
            send_json(res, "200 OK", out);
        });
    });

    // --- Local Agent Token Management ---

    app.get("/api/v1/user/agent-tokens", [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        auto tokens_res = dialog_service_->list_agent_tokens(user->user_id);
        if (!tokens_res.has_value()) {
            send_json(res, "500 Internal Server Error", {{"error", "Failed to list agent tokens"}});
            return;
        }
        nlohmann::json out = nlohmann::json::array();
        for (const auto& t : tokens_res.value()) {
            out.push_back(t.to_json());
        }
        send_json(res, "200 OK", out);
    });

    app.post("/api/v1/user/agent-tokens", [this, get_auth_context, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto ctx = get_auth_context(req);
        auto body = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted]() { *aborted = true; });
        res->onData([this, res, body, aborted, ctx](std::string_view chunk, bool is_last) {
            body->append(chunk.data(), chunk.length());
            if (!is_last || *aborted) return;
            auto auth_res = authenticate_request(ctx.auth_hdr, ctx.cookie_hdr, ctx.remote_user_hdr, ctx.remote_email_hdr, ctx.lookup);
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                send_json(res, "401 Unauthorized", {{"error", "Unauthorized"}});
                return;
            }
            const auto& user = auth_res.value().value();
            std::string name = "Default Local Agent";
            if (!body->empty()) {
                try {
                    auto j = nlohmann::json::parse(*body);
                    if (j.contains("name") && j["name"].is_string()) {
                        name = j["name"].get<std::string>();
                    }
                } catch (...) {}
            }

            auto create_res = dialog_service_->create_agent_token(user.user_id, name);
            if (!create_res.has_value()) {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to create agent token"}});
                return;
            }
            send_json(res, "201 Created", create_res.value().to_json());
        });
    });

    app.del("/api/v1/user/agent-tokens/:id", [this, authenticate_user, check_barrier](auto *res, auto *req) {
        if (check_barrier(res)) return;
        auto user = authenticate_user(req, res);
        if (!user) return;
        std::string token_id = url_decode(req->getParameter(0));
        auto del_res = dialog_service_->revoke_agent_token(user->user_id, token_id);
        if (!del_res.has_value()) {
            if (del_res.error() == ErrorCode::NotFound) {
                send_json(res, "404 Not Found", {{"error", "Token not found"}});
            } else {
                send_json(res, "500 Internal Server Error", {{"error", "Failed to revoke token"}});
            }
            return;
        }
        send_json(res, "200 OK", {{"status", "revoked"}});
    });

    auto handle_agent_status = [this, authenticate_user](auto *res, auto *req) {
        auto user = authenticate_user(req, res);
        if (!user) return;
        auto info_opt = agent_manager_ ? agent_manager_->get_agent_info(user->user_id) : std::nullopt;
        bool online = info_opt.has_value();
        nlohmann::json out = {
            {"online", online},
            {"user_id", user->user_id},
            {"capabilities", nlohmann::json::array()},
            {"default_model", nullptr},
            {"models", nlohmann::json::array()}
        };
        if (online) {
            out["agent_name"] = info_opt->agent_name;
            out["capabilities"] = info_opt->capabilities;
            out["default_model"] = info_opt->default_model.empty()
                ? nlohmann::json(nullptr)
                : nlohmann::json(info_opt->default_model);
            out["models"] = info_opt->models;
        }
        send_json(res, "200 OK", out);
    };

    app.get("/api/v1/user/agent/status", handle_agent_status);
    app.get("/api/v1/user/agent-status", handle_agent_status);
    app.get("/api/v1/agents/status", handle_agent_status);

    // =========================================================================
    // Real-Time Collaborative CRDT & WebSockets Engine (Step 3.2)
    // =========================================================================
    unsigned short ws_idle_timeout = 120;
    if (config_.server.keepalive_timeout_seconds == 0) {
        ws_idle_timeout = 0;
    } else if (config_.server.keepalive_timeout_seconds < 8) {
        ws_idle_timeout = 8;
    } else if (config_.server.keepalive_timeout_seconds > 960) {
        ws_idle_timeout = 960;
    } else {
        ws_idle_timeout = static_cast<unsigned short>(config_.server.keepalive_timeout_seconds);
    }

    app.ws<collab::CollabSocketData>("/ws/collab/:document_id", {
        .compression = uWS::DISABLED,
        .maxPayloadLength = 16 * 1024 * 1024,
        .idleTimeout = ws_idle_timeout,
        .maxBackpressure = 1 * 1024 * 1024,
        .closeOnBackpressureLimit = false,
        .resetIdleTimeoutOnSend = false,
        .sendPingsAutomatically = true,
        .maxLifetime = 0,
        .upgrade = [this](auto *res, auto *req, auto *context) {
            if (!is_running_.load()) {
                res->writeStatus("503 Service Unavailable");
                res->writeHeader("Content-Type", "application/json");
                res->end(nlohmann::json{
                    {"error", "ShuttingDown"},
                    {"message", "Server is shutting down"}
                }.dump());
                return;
            }
            std::string doc_id = url_decode(req->getParameter(0));
            if (doc_id.empty() || doc_id == "by-path") {
                res->writeStatus("404 Not Found");
                res->writeHeader("Content-Type", "application/json");
                res->end(nlohmann::json{
                    {"error", "NotFound"},
                    {"message", "Invalid document ID"}
                }.dump());
                return;
            }
            std::string sec_key = std::string(req->getHeader("sec-websocket-key"));
            std::string sec_proto = std::string(req->getHeader("sec-websocket-protocol"));
            std::string sec_ext = std::string(req->getHeader("sec-websocket-extensions"));

            std::string auth_hdr = std::string(req->getHeader("authorization"));
            std::string cookie_hdr = std::string(req->getHeader("cookie"));

            std::string del_header_name = config_.authn.delegated_header;
            std::string del_email_name = config_.authn.delegated_email_header;
            for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
            for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

            std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
            std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

            // Query parameter fallback (?token= or ?access_token=)
            if (auth_hdr.empty()) {
                std::string token_param = std::string(req->getQuery("token"));
                if (token_param.empty()) {
                    token_param = std::string(req->getQuery("access_token"));
                }
                if (!token_param.empty()) {
                    auth_hdr = "Bearer " + token_param;
                }
            }

            // Sec-WebSocket-Protocol fallback (e.g. "bearer, <token>")
            if (auth_hdr.empty() && !sec_proto.empty()) {
                auto comma_pos = sec_proto.find(',');
                if (comma_pos != std::string::npos) {
                    std::string sub1 = sec_proto.substr(0, comma_pos);
                    std::string sub2 = sec_proto.substr(comma_pos + 1);
                    auto trim = [](std::string s) {
                        while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front()))) s.erase(s.begin());
                        while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) s.pop_back();
                        return s;
                    };
                    sub1 = trim(sub1);
                    sub2 = trim(sub2);
                    if (sub1 == "bearer" && !sub2.empty()) {
                        auth_hdr = "Bearer " + sub2;
                    } else if (!sub1.empty()) {
                        auth_hdr = "Bearer " + sub1;
                    }
                } else if (sec_proto.rfind("bearer ", 0) == 0) {
                    auth_hdr = "Bearer " + sec_proto.substr(7);
                } else if (sec_proto != "bearer") {
                    auth_hdr = "Bearer " + sec_proto;
                }
            }

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                res->writeStatus("401 Unauthorized");
                res->writeHeader("Content-Type", "application/json");
                res->end(nlohmann::json{
                    {"error", "Unauthorized"},
                    {"message", "Authentication required for collaborative session"}
                }.dump());
                return;
            }

            auto user = *auth_res.value();

            // Load document room if not loaded
            auto room = room_manager_->get_room(doc_id);
            std::string fs_path;
            if (!room) {
                auto doc_res = document_service_->get_document_by_id(doc_id, user);
                if (!doc_res.has_value()) {
                    if (doc_res.error() == ErrorCode::PermissionDenied) {
                        res->writeStatus("403 Forbidden");
                        res->writeHeader("Content-Type", "application/json");
                        res->end(nlohmann::json{
                            {"error", "Forbidden"},
                            {"message", "Insufficient permissions for collaborative document room"}
                        }.dump());
                        return;
                    }
                    res->writeStatus("404 Not Found");
                    res->writeHeader("Content-Type", "application/json");
                    res->end(nlohmann::json{
                        {"error", "NotFound"},
                        {"message", "Document does not exist"}
                    }.dump());
                    return;
                }
                fs_path = doc_res->path;
                std::vector<uint8_t> crdt_state;
                if (storage_) {
                    auto crdt_res = storage_->load_crdt_state(doc_id);
                    if (crdt_res.has_value()) {
                        crdt_state = std::move(*crdt_res);
                    }
                }
                room = room_manager_->get_or_create_room(doc_id, doc_res->content, fs_path, crdt_state);
                if (crdt_state.empty() && storage_ && !doc_res->content.empty()) {
                    auto init_bytes = room->compute_sync_step2({});
                    storage_->save_crdt_state(doc_id, init_bytes);
                }
            } else {
                fs_path = room->fs_path();
            }

            room->set_pending_connection(true);

            // Check permissions
            auto access_res = evaluate_access(user, doc_id, fs_path);
            if (!access_res.has_value() || access_res.value() == db::AccessLevel::None) {
                res->writeStatus("403 Forbidden");
                res->writeHeader("Content-Type", "application/json");
                res->end(nlohmann::json{
                    {"error", "Forbidden"},
                    {"message", "Insufficient permissions for collaborative document room"}
                }.dump());
                return;
            }

            db::AccessLevel access_lvl = access_res.value();

            collab::CollabSocketData socket_data{
                .document_id = doc_id,
                .topic = "room:" + doc_id,
                .client_id = auth::generate_random_token(16),
                .user_id = user.user_id,
                .username = user.username,
                .display_name = user.display_name.empty() ? user.username : user.display_name,
                .avatar_color = user.avatar_color.empty() ? "#3b82f6" : user.avatar_color,
                .is_authenticated = true,
                .is_admin = user.is_system_admin,
                .access_level = access_lvl,
                .fs_path = fs_path
            };

            res->template upgrade<collab::CollabSocketData>(
                std::move(socket_data),
                sec_key,
                sec_proto,
                sec_ext,
                context
            );
        },
        .open = [this](auto *ws) {
            auto *data = ws->getUserData();
            if (!data) return;

            {
                std::lock_guard lock(sockets_mutex_);
                active_sockets_[data->document_id].insert(static_cast<void*>(ws));
            }

            ws->subscribe(data->topic);

            auto room = room_manager_->get_room(data->document_id);
            if (!room) {
                std::string resolved_path;
                if (db_pool_ && is_valid_uuid(data->document_id)) {
                    try {
                        auto conn_res = db_pool_->acquire();
                        if (conn_res.has_value()) {
                            pqxx::work tx(conn_res->get());
                            auto r = tx.exec_params(
                                "SELECT fs_path FROM documents WHERE id = $1::uuid;",
                                data->document_id
                            );
                            if (!r.empty() && !r[0][0].is_null()) {
                                resolved_path = std::string(r[0][0].c_str());
                            }
                        }
                    } catch (...) {}
                } else {
                    resolved_path = data->fs_path;
                }

                if (resolved_path.empty()) {
                    std::cerr << "[ERROR] Cannot open collaborative room " << data->document_id
                              << ": missing fs_path or deleted document. Closing socket.\n";
                    ws->close();
                    return;
                }

                std::string initial_content;
                if (storage_) {
                    bool is_bundle = storage_->is_bundle(resolved_path).value_or(false);
                    std::string content_file = is_bundle ? (resolved_path + "/index.md") : resolved_path;
                    auto read_res = storage_->read_file(content_file);
                    if (read_res.has_value()) {
                        initial_content = std::move(*read_res);
                    }
                }

                std::vector<uint8_t> crdt_state;
                if (storage_) {
                    auto crdt_res = storage_->load_crdt_state(data->document_id);
                    if (crdt_res.has_value()) {
                        crdt_state = std::move(*crdt_res);
                    }
                }
                room = room_manager_->get_or_create_room(data->document_id, initial_content, resolved_path, crdt_state);
            } else if (room->fs_path().empty() && !data->fs_path.empty()) {
                room->set_fs_path(data->fs_path);
            }

            room->add_peer(data->client_id, data->username, data->display_name, data->avatar_color);
            std::cout << "[INFO] [ROOM] Client " << data->client_id << " (user '" << data->username
                      << "') joined room for document " << data->document_id << "\n";

            // Phase 1 (Sync Handshake): Server sends its current state vector (SyncStep1) to client
            auto sv = room->get_state_vector();
            std::string frame;
            frame.reserve(2 + sv.size());
            frame.push_back('\x00'); // CRDT Sync
            frame.push_back('\x01'); // SyncStep1
            frame.append(reinterpret_cast<const char*>(sv.data()), sv.size());
            ws->send(frame, uWS::OpCode::BINARY);
        },
        .message = [this](auto *ws, std::string_view msg, uWS::OpCode opCode) {
            (void)opCode;
            if (!is_running_.load()) {
                ws->close();
                return;
            }
            if (msg.empty()) return;
            auto *data = ws->getUserData();
            if (!data) return;

            uint8_t opcode = static_cast<uint8_t>(msg[0]);
            std::string_view payload = msg.substr(1);

            auto room = room_manager_->get_room(data->document_id);
            if (!room) {
                std::string resolved_path;
                if (db_pool_ && is_valid_uuid(data->document_id)) {
                    try {
                        auto conn_res = db_pool_->acquire();
                        if (conn_res.has_value()) {
                            pqxx::work tx(conn_res->get());
                            auto r = tx.exec_params(
                                "SELECT fs_path FROM documents WHERE id = $1::uuid;",
                                data->document_id
                            );
                            if (!r.empty() && !r[0][0].is_null()) {
                                resolved_path = std::string(r[0][0].c_str());
                            }
                        }
                    } catch (...) {}
                } else {
                    resolved_path = data->fs_path;
                }

                if (resolved_path.empty()) {
                    std::cerr << "[WARN] Cannot process message for room " << data->document_id
                              << ": document no longer exists or missing fs_path. Closing socket.\n";
                    ws->close();
                    return;
                }

                std::string initial_content;
                if (storage_) {
                    bool is_bundle = storage_->is_bundle(resolved_path).value_or(false);
                    std::string content_file = is_bundle ? (resolved_path + "/index.md") : resolved_path;
                    auto read_res = storage_->read_file(content_file);
                    if (read_res.has_value()) {
                        initial_content = std::move(*read_res);
                    }
                }

                std::vector<uint8_t> crdt_state;
                if (storage_) {
                    auto crdt_res = storage_->load_crdt_state(data->document_id);
                    if (crdt_res.has_value()) {
                        crdt_state = std::move(*crdt_res);
                    }
                }
                room = room_manager_->get_or_create_room(data->document_id, initial_content, resolved_path, crdt_state);
            } else if (room->fs_path().empty() && !data->fs_path.empty()) {
                room->set_fs_path(data->fs_path);
            }

            switch (opcode) {
                case 0x00: { // 0x00: CRDT Synchronization (Yjs Wire Format)
                    if (payload.empty()) return;
                    uint8_t subtype = static_cast<uint8_t>(payload[0]);
                    std::string_view sub_payload = payload.substr(1);

                    switch (subtype) {
                        case 0x01: { // Subtype 0x01: SyncStep1 (Client transmits local state vector)
                            std::span<const uint8_t> remote_sv(
                                reinterpret_cast<const uint8_t*>(sub_payload.data()),
                                sub_payload.size()
                            );
                            auto diff = room->compute_sync_step2(remote_sv);
                            std::string reply;
                            reply.reserve(2 + diff.size());
                            reply.push_back('\x00');
                            reply.push_back('\x02'); // SyncStep2
                            reply.append(reinterpret_cast<const char*>(diff.data()), diff.size());
                            ws->send(reply, uWS::OpCode::BINARY);
                            break;
                        }
                        case 0x02: { // Subtype 0x02: SyncStep2 (Client returns missing document updates)
                            if (is_backup_barrier_active()) {
                                if (data->access_level >= db::AccessLevel::Edit || data->is_admin) {
                                    std::lock_guard lock(barrier_queue_mutex_);
                                    barrier_update_queue_.push_back({
                                        .document_id = data->document_id,
                                        .topic = data->topic,
                                        .subtype = 0x02,
                                        .update_data = std::string(sub_payload)
                                    });
                                } else {
                                    std::cout << "[WARN] [EDIT_REJECTED] Rejected SyncStep2 from user '"
                                              << data->username << "' (client " << data->client_id
                                              << ") on document " << data->document_id << ": insufficient permissions\n";
                                }
                                break;
                            }
                            if (data->access_level >= db::AccessLevel::Edit || data->is_admin) {
                                std::span<const uint8_t> update_data(
                                    reinterpret_cast<const uint8_t*>(sub_payload.data()),
                                    sub_payload.size()
                                );
                                auto apply_res = room->apply_client_update(update_data);
                                if (apply_res.has_value()) {
                                    if (room->is_dirty()) {
                                        room->record_editor(data->user_id, data->display_name.empty() ? data->username : data->display_name);
                                        std::string broadcast_msg;
                                        broadcast_msg.reserve(2 + sub_payload.size());
                                        broadcast_msg.push_back('\x00');
                                        broadcast_msg.push_back('\x03'); // SyncUpdate
                                        broadcast_msg.append(sub_payload.data(), sub_payload.size());
                                        ws->publish(data->topic, broadcast_msg, uWS::OpCode::BINARY);
                                    } else {
                                        // Update was deduplicated; transmit authoritative room state back to client to reset client
                                        auto diff = room->compute_sync_step2({});
                                        std::string reply;
                                        reply.reserve(2 + diff.size());
                                        reply.push_back('\x00');
                                        reply.push_back('\x02'); // SyncStep2
                                        reply.append(reinterpret_cast<const char*>(diff.data()), diff.size());
                                        ws->send(reply, uWS::OpCode::BINARY);
                                    }
                                } else {
                                    std::cout << "[WARN] [EDIT_REJECTED] Failed to apply SyncStep2 update from user '"
                                              << data->username << "' (client " << data->client_id
                                              << ") on document " << data->document_id << ": " << to_string(apply_res.error()) << "\n";
                                }
                            } else {
                                std::cout << "[WARN] [EDIT_REJECTED] Rejected SyncStep2 from user '"
                                          << data->username << "' (client " << data->client_id
                                          << ") on document " << data->document_id << ": insufficient permissions\n";
                                auto diff = room->compute_sync_step2({});
                                std::string reply;
                                reply.reserve(2 + diff.size());
                                reply.push_back('\x00');
                                reply.push_back('\x02'); // SyncStep2
                                reply.append(reinterpret_cast<const char*>(diff.data()), diff.size());
                                ws->send(reply, uWS::OpCode::BINARY);
                            }
                            break;
                        }
                        case 0x03: { // Subtype 0x03: SyncUpdate (Incremental document edit delta)
                            if (is_backup_barrier_active()) {
                                if (data->access_level >= db::AccessLevel::Edit || data->is_admin) {
                                    std::lock_guard lock(barrier_queue_mutex_);
                                    barrier_update_queue_.push_back({
                                        .document_id = data->document_id,
                                        .topic = data->topic,
                                        .subtype = 0x03,
                                        .update_data = std::string(sub_payload)
                                    });
                                } else {
                                    std::cout << "[WARN] [EDIT_REJECTED] Rejected SyncUpdate from user '"
                                              << data->username << "' (client " << data->client_id
                                              << ") on document " << data->document_id << ": insufficient permissions\n";
                                }
                                break;
                            }
                            if (data->access_level >= db::AccessLevel::Edit || data->is_admin) {
                                std::span<const uint8_t> update_data(
                                    reinterpret_cast<const uint8_t*>(sub_payload.data()),
                                    sub_payload.size()
                                );
                                auto apply_res = room->apply_client_update(update_data);
                                if (apply_res.has_value()) {
                                    if (room->is_dirty()) {
                                        room->record_editor(data->user_id, data->display_name.empty() ? data->username : data->display_name);
                                        ws->publish(data->topic, msg, uWS::OpCode::BINARY);
                                    } else {
                                        auto diff = room->compute_sync_step2({});
                                        std::string reply;
                                        reply.reserve(2 + diff.size());
                                        reply.push_back('\x00');
                                        reply.push_back('\x02'); // SyncStep2
                                        reply.append(reinterpret_cast<const char*>(diff.data()), diff.size());
                                        ws->send(reply, uWS::OpCode::BINARY);
                                    }
                                } else {
                                    std::cout << "[WARN] [EDIT_REJECTED] Failed to apply SyncUpdate from user '"
                                              << data->username << "' (client " << data->client_id
                                              << ") on document " << data->document_id << ": " << to_string(apply_res.error()) << "\n";
                                }
                            } else {
                                std::cout << "[WARN] [EDIT_REJECTED] Rejected SyncUpdate from user '"
                                          << data->username << "' (client " << data->client_id
                                          << ") on document " << data->document_id << ": insufficient permissions\n";
                                auto diff = room->compute_sync_step2({});
                                std::string reply;
                                reply.reserve(2 + diff.size());
                                reply.push_back('\x00');
                                reply.push_back('\x02'); // SyncStep2
                                reply.append(reinterpret_cast<const char*>(diff.data()), diff.size());
                                ws->send(reply, uWS::OpCode::BINARY);
                            }
                            break;
                        }
                        default:
                            break;
                    }
                    break;
                }
                case 0x01: { // 0x01: Awareness and cursor coordinates
                    ws->publish(data->topic, msg, uWS::OpCode::BINARY);
                    break;
                }
                case 0x02: { // 0x02: Review event notifications
                    ws->publish(data->topic, msg, uWS::OpCode::BINARY);
                    break;
                }
                case 0x03: { // 0x03: Ping heartbeat
                    std::string pong;
                    pong.reserve(1 + payload.size());
                    pong.push_back('\x04'); // 0x04: Pong heartbeat
                    pong.append(payload.data(), payload.size());
                    ws->send(pong, uWS::OpCode::BINARY);
                    break;
                }
                case 0x04: { // 0x04: Pong heartbeat
                    break;
                }
                default:
                    break;
            }
        },
        .close = [&app, this](auto *ws, int code, std::string_view message) {
            (void)code;
            (void)message;
            auto *data = ws->getUserData();
            if (!data) return;

            {
                std::lock_guard lock(sockets_mutex_);
                auto it = active_sockets_.find(data->document_id);
                if (it != active_sockets_.end()) {
                    it->second.erase(static_cast<void*>(ws));
                    if (it->second.empty()) {
                        active_sockets_.erase(it);
                    }
                }
            }

            auto room = room_manager_->get_room(data->document_id);
            if (room) {
                room->remove_peer(data->client_id);
            }
            std::cout << "[INFO] [ROOM] Client " << data->client_id << " (user '" << data->username
                      << "') left room for document " << data->document_id << "\n";

            nlohmann::json departure_payload = {
                {"type", "departure"},
                {"client_id", data->client_id},
                {"username", data->username}
            };
            std::string dep_msg;
            dep_msg.push_back('\x01');
            dep_msg.append(departure_payload.dump());
            app.publish(data->topic, dep_msg, uWS::OpCode::BINARY);
        }
    });

    // =========================================================================
    // Local Agent WebSocket Gateway (/api/v1/agents/ws)
    // =========================================================================
    app.ws<dialog::AgentSocketData>("/api/v1/agents/ws", {
        .compression = uWS::DISABLED,
        .maxPayloadLength = 16 * 1024 * 1024,
        .idleTimeout = ws_idle_timeout,
        .maxBackpressure = 1 * 1024 * 1024,
        .closeOnBackpressureLimit = false,
        .resetIdleTimeoutOnSend = true,
        .sendPingsAutomatically = true,
        .maxLifetime = 0,
        .upgrade = [this](auto *res, auto *req, auto *context) {
            if (!is_running_.load()) {
                res->writeStatus("503 Service Unavailable");
                res->writeHeader("Content-Type", "application/json");
                res->end("{\"error\":\"ShuttingDown\"}");
                return;
            }

            std::string sec_key = std::string(req->getHeader("sec-websocket-key"));
            std::string sec_proto = std::string(req->getHeader("sec-websocket-protocol"));
            std::string sec_ext = std::string(req->getHeader("sec-websocket-extensions"));

            std::string user_id;
            bool authenticated = false;

            // 1. Delegated auth: when configured, trust the proxy's identity header and skip agent token
            if (config_.authn.provider == "delegated" && delegated_provider_) {
                std::string del_header_name = config_.authn.delegated_header;
                std::string del_email_name = config_.authn.delegated_email_header;
                for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
                for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

                std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
                std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

                if (!remote_user_hdr.empty()) {
                    auto del_res = delegated_provider_->authenticate(remote_user_hdr, remote_email_hdr, make_header_lookup(req));
                    if (del_res.has_value() && del_res.value().has_value()) {
                        user_id = del_res.value()->user_id;
                        authenticated = true;
                    }
                }
            }

            // 2. Or else read the agent token from query string before Authorization
            if (!authenticated) {
                std::string token = std::string(req->getQuery("token"));
                if (token.empty()) {
                    token = std::string(req->getQuery("access_token"));
                }
                if (token.empty()) {
                    std::string auth_hdr = std::string(req->getHeader("authorization"));
                    if (!auth_hdr.empty()) {
                        auto extracted = auth::extract_bearer_token(auth_hdr);
                        if (extracted.has_value()) {
                            token = *extracted;
                        } else {
                            token = auth_hdr;
                        }
                    }
                }

                if (token.empty()) {
                    res->writeStatus("401 Unauthorized");
                    res->writeHeader("Content-Type", "application/json");
                    res->end("{\"error\":\"Missing agent token\"}");
                    return;
                }

                auto val_res = dialog_service_->validate_agent_token(token);
                if (!val_res.has_value() || !val_res.value().has_value()) {
                    res->writeStatus("401 Unauthorized");
                    res->writeHeader("Content-Type", "application/json");
                    res->end("{\"error\":\"Invalid or revoked agent token\"}");
                    return;
                }

                user_id = val_res.value().value();
            }
            std::string agent_name = std::string(req->getHeader("x-agent-name"));
            if (agent_name.empty()) {
                agent_name = std::string(req->getQuery("name"));
            }
            if (agent_name.empty()) {
                agent_name = "Default Local Agent";
            }

            res->template upgrade<dialog::AgentSocketData>({
                .user_id = user_id,
                .agent_name = agent_name,
                .topic = "agent:" + user_id,
                .connected_at = std::chrono::system_clock::now()
            }, sec_key, sec_proto, sec_ext, context);
        },
        .open = [&app, this](auto *ws) {
            auto *data = ws->getUserData();
            if (!data) return;
            ws->subscribe(data->topic);
            if (agent_manager_) {
                agent_manager_->register_agent(data->user_id, static_cast<void*>(ws), data->agent_name);
            }
            nlohmann::json ack = {
                {"type", "agent_ack"},
                {"status", "connected"},
                {"user_id", data->user_id},
                {"agent_name", data->agent_name},
                {"server_version", CME_VERSION_STRING}
            };
            ws->send(ack.dump(), uWS::OpCode::TEXT);

            // Broadcast real-time agent presence to all active UI dialog connections for this user
            nlohmann::json status_evt = {
                {"type", "agent_status"},
                {"online", true},
                {"agent_name", data->agent_name},
                {"user_id", data->user_id}
            };
            app.publish("user:" + data->user_id, status_evt.dump(), uWS::OpCode::TEXT);
        },
        .message = [this](auto *ws, std::string_view message, uWS::OpCode opCode) {
            auto *data = ws->getUserData();
            if (!data) return;

            if (opCode == uWS::OpCode::TEXT) {
                try {
                    auto j = nlohmann::json::parse(message);
                    std::string type = j.value("type", "");
                    if (type == "ping") {
                        ws->send("{\"type\":\"pong\"}", uWS::OpCode::TEXT);
                    } else if (type == "agent_capabilities") {
                        if (agent_manager_) {
                            std::string def_model = j.value("default_model", "");
                            nlohmann::json models_arr = j.contains("models") && j["models"].is_array()
                                ? j["models"]
                                : nlohmann::json::array();
                            std::vector<std::string> caps;
                            if (j.contains("capabilities") && j["capabilities"].is_array()) {
                                for (const auto& c : j["capabilities"]) {
                                    if (c.is_string()) caps.push_back(c.get<std::string>());
                                }
                            }
                            agent_manager_->update_agent_capabilities(data->user_id, def_model, models_arr, caps);
                            auto updated_info = agent_manager_->get_agent_info(data->user_id);
                            if (updated_info.has_value()) {
                                nlohmann::json status_evt = {
                                    {"type", "agent_status"},
                                    {"online", true},
                                    {"agent_name", updated_info->agent_name},
                                    {"user_id", data->user_id},
                                    {"capabilities", updated_info->capabilities},
                                    {"default_model", updated_info->default_model.empty()
                                        ? nlohmann::json(nullptr)
                                        : nlohmann::json(updated_info->default_model)},
                                    {"models", updated_info->models}
                                };
                                agent_manager_->send_to_user(data->user_id, status_evt.dump());
                            }
                        }
                    } else if (type == "token_stream" || type == "tool_activity") {
                        std::string dialog_id = j.value("dialog_id", "");
                        if (!dialog_id.empty() && agent_manager_) {
                            if (type == "token_stream") {
                                agent_manager_->append_streaming_delta(dialog_id, j.value("delta", ""));
                            } else if (type == "tool_activity") {
                                agent_manager_->update_tool_activity(
                                    dialog_id,
                                    j.value("tool", "local_tool"),
                                    j.value("status", "running")
                                );
                            }
                            agent_manager_->send_to_dialog(dialog_id, std::string(message));
                        }
                    } else if (type == "diff_proposal" || type == "agent_action") {
                        std::string dialog_id = j.value("dialog_id", "");
                        if (!dialog_id.empty() && agent_manager_) {
                            auto enriched = agent_manager_->enqueue_dialog_event(data->user_id, dialog_id, j);
                            // Broadcast on user topic so both active and background UI clients receive it once
                            agent_manager_->send_to_user(data->user_id, enriched.dump());
                        }
                    } else if (type == "prompt_complete") {
                        std::string dialog_id = j.value("dialog_id", "");
                        if (!dialog_id.empty() && agent_manager_) {
                            agent_manager_->track_prompt_completed(dialog_id);
                        }
                        std::string content = j.value("content", "");
                        nlohmann::json ctx = j.value("context_snapshot", nlohmann::json::object());
                        if (!ctx.is_object()) {
                            ctx = nlohmann::json::object();
                        }
                        if (j.contains("model") && j["model"].is_string() && !ctx.contains("model")) {
                            ctx["model"] = j["model"].get<std::string>();
                        }
                        nlohmann::json complete_event = j;
                        std::string saved_msg_id;
                        std::string saved_msg_at;
                        if (!dialog_id.empty() && !content.empty() && dialog_service_) {
                            auto add_res = dialog_service_->add_message(data->user_id, dialog_id, "assistant", content, ctx);
                            if (add_res.has_value()) {
                                complete_event["message"] = add_res.value().to_json();
                                saved_msg_id = add_res.value().id;
                                saved_msg_at = add_res.value().created_at;
                            }
                        }
                        if (!dialog_id.empty() && agent_manager_) {
                            agent_manager_->send_to_dialog(dialog_id, complete_event.dump());
                            nlohmann::json activity_evt = {
                                {"type", "dialog_activity"},
                                {"dialog_id", dialog_id},
                                {"event", "prompt_complete"},
                                {"is_generating", false},
                                {"last_message_id", saved_msg_id.empty() ? nlohmann::json(nullptr) : nlohmann::json(saved_msg_id)},
                                {"last_message_role", saved_msg_id.empty() ? nlohmann::json(nullptr) : nlohmann::json("assistant")},
                                {"last_message_at", saved_msg_at.empty() ? nlohmann::json(nullptr) : nlohmann::json(saved_msg_at)}
                            };
                            agent_manager_->send_to_user(data->user_id, activity_evt.dump());
                        }
                    } else if (type == "prompt_stopped" || type == "prompt_failed") {
                        std::string dialog_id = j.value("dialog_id", "");
                        if (!dialog_id.empty() && agent_manager_) {
                            agent_manager_->track_prompt_completed(dialog_id);
                            agent_manager_->send_to_dialog(dialog_id, std::string(message));
                            nlohmann::json activity_evt = {
                                {"type", "dialog_activity"},
                                {"dialog_id", dialog_id},
                                {"event", type},
                                {"is_generating", false}
                            };
                            agent_manager_->send_to_user(data->user_id, activity_evt.dump());
                        }
                    }
                } catch (const std::exception& e) {
                    std::cerr << "[WARN] Invalid JSON from agent " << data->user_id << ": " << e.what() << "\n";
                }
            }
        },
        .drain = [](auto* /*ws*/) {},
        .ping = [](auto* /*ws*/, std::string_view /*message*/) {},
        .pong = [](auto* /*ws*/, std::string_view /*message*/) {},
        .close = [&app, this](auto *ws, int /*code*/, std::string_view /*message*/) {
            auto *data = ws->getUserData();
            if (!data) return;
            std::vector<std::string> pending_dialogs;
            if (agent_manager_) {
                pending_dialogs = agent_manager_->get_and_clear_pending_dialogs(data->user_id);
                agent_manager_->unregister_agent(data->user_id, static_cast<void*>(ws));
            }
            nlohmann::json status_evt = {
                {"type", "agent_status"},
                {"online", false},
                {"user_id", data->user_id}
            };
            app.publish("user:" + data->user_id, status_evt.dump(), uWS::OpCode::TEXT);

            for (const auto& dlg_id : pending_dialogs) {
                std::string err_text = "⚠️ **Agent Disconnected:** The local agent disconnected while generating a response. Please ensure your agent is running and try again.";
                nlohmann::json fail_evt = {
                    {"type", "prompt_failed"},
                    {"dialog_id", dlg_id},
                    {"error", "Agent disconnected while generating response"}
                };
                std::string saved_err_id;
                std::string saved_err_at;
                if (dialog_service_) {
                    auto add_res = dialog_service_->add_message(data->user_id, dlg_id, "assistant", err_text, nlohmann::json::object());
                    if (add_res.has_value()) {
                        fail_evt["message"] = add_res.value().to_json();
                        saved_err_id = add_res.value().id;
                        saved_err_at = add_res.value().created_at;
                    }
                }
                if (agent_manager_) {
                    agent_manager_->send_to_dialog(dlg_id, fail_evt.dump());
                    nlohmann::json activity_evt = {
                        {"type", "dialog_activity"},
                        {"dialog_id", dlg_id},
                        {"event", "prompt_failed"},
                        {"is_generating", false},
                        {"last_message_id", saved_err_id.empty() ? nlohmann::json(nullptr) : nlohmann::json(saved_err_id)},
                        {"last_message_role", saved_err_id.empty() ? nlohmann::json(nullptr) : nlohmann::json("assistant")},
                        {"last_message_at", saved_err_at.empty() ? nlohmann::json(nullptr) : nlohmann::json(saved_err_at)}
                    };
                    agent_manager_->send_to_user(data->user_id, activity_evt.dump());
                }
            }
        }
    });

    // =========================================================================
    // Dialog Event Stream WebSocket for UI Clients (/ws/dialog/:dialog_id)
    // =========================================================================
    app.ws<dialog::DialogSocketData>("/ws/dialog/:dialog_id", {
        .compression = uWS::DISABLED,
        .maxPayloadLength = 16 * 1024 * 1024,
        .idleTimeout = ws_idle_timeout,
        .maxBackpressure = 1 * 1024 * 1024,
        .closeOnBackpressureLimit = false,
        .resetIdleTimeoutOnSend = true,
        .sendPingsAutomatically = true,
        .maxLifetime = 0,
        .upgrade = [this](auto *res, auto *req, auto *context) {
            if (!is_running_.load()) {
                res->writeStatus("503 Service Unavailable");
                res->writeHeader("Content-Type", "application/json");
                res->end("{\"error\":\"ShuttingDown\"}");
                return;
            }

            std::string dialog_id = url_decode(req->getParameter(0));
            if (dialog_id.empty()) {
                res->writeStatus("404 Not Found");
                res->writeHeader("Content-Type", "application/json");
                res->end("{\"error\":\"Invalid dialog ID\"}");
                return;
            }

            std::string sec_key = std::string(req->getHeader("sec-websocket-key"));
            std::string sec_proto = std::string(req->getHeader("sec-websocket-protocol"));
            std::string sec_ext = std::string(req->getHeader("sec-websocket-extensions"));

            std::string auth_hdr = std::string(req->getHeader("authorization"));
            std::string cookie_hdr = std::string(req->getHeader("cookie"));

            std::string del_header_name = config_.authn.delegated_header;
            std::string del_email_name = config_.authn.delegated_email_header;
            for (auto& c : del_header_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
            for (auto& c : del_email_name) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

            std::string remote_user_hdr = std::string(req->getHeader(del_header_name));
            std::string remote_email_hdr = std::string(req->getHeader(del_email_name));

            if (auth_hdr.empty()) {
                std::string token_param = std::string(req->getQuery("token"));
                if (token_param.empty()) token_param = std::string(req->getQuery("access_token"));
                if (!token_param.empty()) {
                    auth_hdr = "Bearer " + token_param;
                }
            }

            auto auth_res = authenticate_request(auth_hdr, cookie_hdr, remote_user_hdr, remote_email_hdr, make_header_lookup(req));
            if (!auth_res.has_value() || !auth_res.value().has_value()) {
                res->writeStatus("401 Unauthorized");
                res->writeHeader("Content-Type", "application/json");
                res->end("{\"error\":\"Unauthorized\"}");
                return;
            }

            const auto& user = auth_res.value().value();
            auto dlg_res = dialog_service_->get_dialog(user.user_id, dialog_id);
            if (!dlg_res.has_value()) {
                res->writeStatus("404 Not Found");
                res->writeHeader("Content-Type", "application/json");
                res->end("{\"error\":\"Dialog not found\"}");
                return;
            }

            res->template upgrade<dialog::DialogSocketData>({
                .user_id = user.user_id,
                .dialog_id = dialog_id,
                .topic = "dialog:" + dialog_id
            }, sec_key, sec_proto, sec_ext, context);
        },
        .open = [this](auto *ws) {
            auto *data = ws->getUserData();
            if (!data) return;
            ws->subscribe(data->topic);
            ws->subscribe("user:" + data->user_id);
            nlohmann::json conn = {
                {"type", "connected"},
                {"dialog_id", data->dialog_id},
                {"is_generating", false},
                {"generating_started_at", nullptr},
                {"last_activity_at", nullptr},
                {"streaming_content", ""},
                {"active_tool_activity", nullptr},
                {"pending_dialogs", nlohmann::json::object()},
                {"queued_events", nlohmann::json::array()}
            };
            if (agent_manager_) {
                auto queued = agent_manager_->get_queued_dialog_events(data->dialog_id);
                nlohmann::json queued_arr = nlohmann::json::array();
                for (auto& ev : queued) {
                    queued_arr.push_back(std::move(ev));
                }
                conn["queued_events"] = std::move(queued_arr);

                auto all_pending = agent_manager_->get_user_pending_prompts(data->user_id);
                nlohmann::json pending_obj = nlohmann::json::object();
                for (const auto& [dlg_id, info] : all_pending) {
                    pending_obj[dlg_id] = {
                        {"started_at", info.started_at_ms},
                        {"last_activity_at", info.last_activity_ms}
                    };
                }
                conn["pending_dialogs"] = std::move(pending_obj);

                auto it = all_pending.find(data->dialog_id);
                if (it != all_pending.end()) {
                    conn["is_generating"] = true;
                    conn["generating_started_at"] = it->second.started_at_ms;
                    conn["last_activity_at"] = it->second.last_activity_ms;
                    conn["streaming_content"] = it->second.streaming_content;
                    if (!it->second.active_tool.empty()) {
                        conn["active_tool_activity"] = {
                            {"tool", it->second.active_tool},
                            {"status", it->second.active_tool_status}
                        };
                    }
                }
            }
            ws->send(conn.dump(), uWS::OpCode::TEXT);
        },
        .message = [this](auto *ws, std::string_view message, uWS::OpCode opCode) {
            if (opCode == uWS::OpCode::TEXT) {
                if (message == "ping" || message == "{\"type\":\"ping\"}") {
                    ws->send("{\"type\":\"pong\"}", uWS::OpCode::TEXT);
                    return;
                }
                try {
                    auto j = nlohmann::json::parse(message);
                    std::string type = j.value("type", "");
                    if (type == "stop_prompt") {
                        auto *data = ws->getUserData();
                        if (data && agent_manager_) {
                            agent_manager_->track_prompt_completed(data->dialog_id);
                            nlohmann::json stop_req = {
                                {"type", "stop_prompt"},
                                {"dialog_id", data->dialog_id}
                            };
                            agent_manager_->send_to_agent(data->user_id, stop_req.dump());

                            nlohmann::json stop_evt = {
                                {"type", "prompt_stopped"},
                                {"dialog_id", data->dialog_id}
                            };
                            agent_manager_->send_to_dialog(data->dialog_id, stop_evt.dump());

                            nlohmann::json activity_evt = {
                                {"type", "dialog_activity"},
                                {"dialog_id", data->dialog_id},
                                {"event", "prompt_stopped"},
                                {"is_generating", false}
                            };
                            agent_manager_->send_to_user(data->user_id, activity_evt.dump());
                        }
                    } else if (type == "ack_dialog_event") {
                        auto *data = ws->getUserData();
                        if (data && agent_manager_) {
                            std::string target_dialog_id = j.value("dialog_id", data->dialog_id);
                            std::string event_id = j.value("event_id", "");
                            if (!target_dialog_id.empty() && !event_id.empty()) {
                                agent_manager_->ack_dialog_event(data->user_id, target_dialog_id, event_id);
                            }
                        }
                    }
                } catch (...) {}
            }
        },
        .drain = [](auto* /*ws*/) {},
        .ping = [](auto* /*ws*/, std::string_view /*message*/) {},
        .pong = [](auto* /*ws*/, std::string_view /*message*/) {},
        .close = [](auto* /*ws*/, int /*code*/, std::string_view /*message*/) {}
    });

    // Embedded UI Static Asset & SPA Fallback Serving
    if (config_.ui.embedded && !config_.ui.dist_dir.empty()) {
        std::filesystem::path dist_root;
        std::error_code ec;
        if (std::filesystem::exists(config_.ui.dist_dir, ec)) {
            dist_root = std::filesystem::canonical(config_.ui.dist_dir, ec);
        } else {
            dist_root = std::filesystem::absolute(config_.ui.dist_dir);
        }

        app.get("/*", [this, dist_root](auto *res, auto *req) {
            std::string url(req->getUrl());

            // Never serve frontend HTML for unmatched API or WebSocket routes
            if (url.starts_with("/api/") || url.starts_with("/ws/")) {
                send_json(res, "404 Not Found", {{"error", "Not found"}, {"code", "NOT_FOUND"}});
                return;
            }

            std::string decoded = url_decode(url);
            std::filesystem::path rel_path = decoded;
            if (rel_path.is_absolute()) {
                rel_path = rel_path.relative_path();
            }

            std::filesystem::path target_file;
            std::error_code ec;

            if (decoded.empty() || decoded == "/") {
                target_file = dist_root / "index.html";
            } else {
                std::filesystem::path candidate = dist_root / rel_path;
                if (std::filesystem::exists(candidate, ec) && !std::filesystem::is_directory(candidate, ec)) {
                    target_file = candidate;
                } else if (candidate.has_extension() && candidate.extension() != ".html") {
                    // Explicit static asset requested but not found -> 404
                    res->writeStatus("404 Not Found");
                    write_cors_headers(res, req->getHeader("origin"));
                    res->end("Not Found");
                    return;
                } else {
                    // SPA route fallback (e.g. /tasks, /trash, /doc/:id) -> serve index.html
                    target_file = dist_root / "index.html";
                }
            }

            // Path traversal prevention: verify canonical target resides within dist_root
            auto canonical_target = std::filesystem::weakly_canonical(target_file, ec);
            auto root_str = dist_root.lexically_normal().string();
            auto target_str = canonical_target.lexically_normal().string();

            if (target_str.rfind(root_str, 0) != 0 || !std::filesystem::exists(canonical_target, ec)) {
                res->writeStatus("404 Not Found");
                write_cors_headers(res, req->getHeader("origin"));
                res->end("Not Found");
                return;
            }

            std::ifstream file(canonical_target, std::ios::binary);
            if (!file) {
                res->writeStatus("404 Not Found");
                write_cors_headers(res, req->getHeader("origin"));
                res->end("Not Found");
                return;
            }

            std::string body((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
            std::string_view content_type = get_mime_type(canonical_target);

            res->writeStatus("200 OK");
            write_cors_headers(res, req->getHeader("origin"));
            res->writeHeader("Content-Type", content_type);
            if (canonical_target.filename() == "index.html") {
                res->writeHeader("Cache-Control", "no-cache, no-store, must-revalidate");
            } else {
                res->writeHeader("Cache-Control", "public, max-age=31536000, immutable");
            }
            res->end(body);
        });
    } else {
        app.get("/", [this](auto *res, auto *req) {
            (void)req;
            send_json(res, "200 OK", {
                {"name", "Collaborative Markdown Editor"},
                {"version", CME_VERSION_STRING},
                {"status", "running"}
            });
        });
    }

    // Bind listener
    app.listen(config_.server.bind, config_.server.port, [this](auto *token) {
        if (token) {
            us_listen_socket_ = token;
            std::cout << "[INFO] CME Server listening on http://"
                      << config_.server.bind << ":" << config_.server.port << "\n";
        } else {
            std::cerr << "[FATAL] Failed to listen on "
                      << config_.server.bind << ":" << config_.server.port << "\n";
            is_running_ = false;
        }
    });

    if (!is_running_) {
        return std::unexpected(ErrorCode::IoError);
    }

    // Run epoll event loop (blocks until loop is stopped)
    app.run();

    uws_app_ = nullptr;
    return {};
}

void Server::stop() {
    if (is_running_.exchange(false)) {
        // 1. Drain & apply any remaining queued barrier updates before shutting down
        {
            backup_barrier_active_.store(false);
            std::vector<QueuedBarrierUpdate> pending;
            {
                std::lock_guard lock(barrier_queue_mutex_);
                pending = std::move(barrier_update_queue_);
                barrier_update_queue_.clear();
            }
            for (const auto& item : pending) {
                if (!room_manager_) continue;
                auto room = room_manager_->get_room(item.document_id);
                if (!room) continue;

                std::span<const uint8_t> update_data(
                    reinterpret_cast<const uint8_t*>(item.update_data.data()),
                    item.update_data.size()
                );
                room->apply_client_update(update_data);
            }
        }

        // 2. Stop network listeners and close all client connections first
        // so no further connections, HTTP requests, or WebSocket edits can arrive.
        if (search_thread_pool_) {
            search_thread_pool_->stop();
        }
        if (tikz_thread_pool_) {
            tikz_thread_pool_->stop();
        }

        if (uws_loop_) {
            auto *loop = static_cast<uWS::Loop*>(uws_loop_);
            if (loop_thread_id_ != std::thread::id{} && std::this_thread::get_id() != loop_thread_id_) {
                std::promise<void> close_promise;
                auto close_future = close_promise.get_future();
                loop->defer([this, &close_promise]() {
                    if (us_listen_socket_) {
                        us_listen_socket_close(0, static_cast<struct us_listen_socket_t*>(us_listen_socket_));
                        us_listen_socket_ = nullptr;
                    }
                    if (uws_app_) {
                        auto *app = static_cast<uWS::App*>(uws_app_);
                        app->close();
                    }
                    close_promise.set_value();
                });
                if (close_future.wait_for(std::chrono::seconds(5)) == std::future_status::timeout) {
                    std::cerr << "[WARN] Timed out waiting for uWS loop to close sockets on shutdown.\n";
                }
            } else {
                if (us_listen_socket_) {
                    us_listen_socket_close(0, static_cast<struct us_listen_socket_t*>(us_listen_socket_));
                    us_listen_socket_ = nullptr;
                }
                if (uws_app_) {
                    auto *app = static_cast<uWS::App*>(uws_app_);
                    app->close();
                }
            }
        }

        // 3. Stop persistence worker and flush all dirty documents to disk and DB.
        // With network closed, no more edits can arrive, ensuring complete data consistency.
        if (persistence_worker_) {
            persistence_worker_->stop();
        }

        // 4. ONLY after all dirty documents are safely persisted to storage,
        // release the instance lease in the database so standby can take over.
        if (lease_manager_) {
            lease_manager_->stop();
        }
    }
}

void Server::broadcast_review_event(const std::string& document_id, const nlohmann::json& payload) {
    std::string msg;
    msg.push_back('\x02'); // Opcode 0x02: Review event
    msg.append(payload.dump());
    broadcast_to_room(document_id, msg, true);
}

void Server::broadcast_to_room(const std::string& document_id, std::string_view message, bool binary) {
    if (!uws_app_ || !uws_loop_) return;
    auto* loop = static_cast<uWS::Loop*>(uws_loop_);
    auto* app = static_cast<uWS::App*>(uws_app_);
    std::string topic = "room:" + document_id;
    std::string msg_copy(message);
    loop->defer([app, topic = std::move(topic), msg = std::move(msg_copy), binary]() {
        app->publish(topic, msg, binary ? uWS::OpCode::BINARY : uWS::OpCode::TEXT);
    });
}

void Server::close_document_sockets(const std::string& document_id) {
    if (!uws_loop_) return;
    auto* loop = static_cast<uWS::Loop*>(uws_loop_);

    auto do_close = [this, document_id]() {
        std::vector<void*> sockets_to_close;
        {
            std::lock_guard lock(sockets_mutex_);
            auto it = active_sockets_.find(document_id);
            if (it != active_sockets_.end()) {
                sockets_to_close.assign(it->second.begin(), it->second.end());
                active_sockets_.erase(it);
            }
        }
        for (void* ptr : sockets_to_close) {
            auto* ws = static_cast<uWS::WebSocket<false, true, collab::CollabSocketData>*>(ptr);
            ws->close();
        }
    };

    if (loop_thread_id_ != std::thread::id{} && std::this_thread::get_id() == loop_thread_id_) {
        do_close();
    } else {
        loop->defer(std::move(do_close));
    }
}

void Server::close_directory_sockets(const std::string& directory_path) {
    if (!uws_loop_) return;
    auto* loop = static_cast<uWS::Loop*>(uws_loop_);

    std::string norm_del = directory_path;
    while (!norm_del.empty() && norm_del.front() == '/') norm_del.erase(0, 1);
    while (!norm_del.empty() && norm_del.back() == '/') norm_del.pop_back();
    std::string del_prefix = norm_del + "/";

    auto do_close = [this, norm_del, del_prefix]() {
        std::vector<void*> sockets_to_close;
        {
            std::lock_guard lock(sockets_mutex_);
            for (auto it = active_sockets_.begin(); it != active_sockets_.end(); ) {
                bool match = false;
                for (void* ptr : it->second) {
                    auto* ws = static_cast<uWS::WebSocket<false, true, collab::CollabSocketData>*>(ptr);
                    auto* data = ws->getUserData();
                    if (data) {
                        std::string cur_path = data->fs_path;
                        while (!cur_path.empty() && cur_path.front() == '/') cur_path.erase(0, 1);
                        while (!cur_path.empty() && cur_path.back() == '/') cur_path.pop_back();
                        if (cur_path == norm_del || cur_path.starts_with(del_prefix)) {
                            match = true;
                            break;
                        }
                    }
                }
                if (match) {
                    sockets_to_close.insert(sockets_to_close.end(), it->second.begin(), it->second.end());
                    it = active_sockets_.erase(it);
                } else {
                    ++it;
                }
            }
        }
        for (void* ptr : sockets_to_close) {
            auto* ws = static_cast<uWS::WebSocket<false, true, collab::CollabSocketData>*>(ptr);
            ws->close();
        }
    };

    if (loop_thread_id_ != std::thread::id{} && std::this_thread::get_id() == loop_thread_id_) {
        do_close();
    } else {
        loop->defer(std::move(do_close));
    }
}

void Server::close_user_sockets(const std::string& user_id) {
    if (!uws_loop_) return;
    auto* loop = static_cast<uWS::Loop*>(uws_loop_);

    auto do_close = [this, user_id]() {
        std::vector<void*> sockets_to_close;
        {
            std::lock_guard lock(sockets_mutex_);
            for (auto& [doc_id, sockets] : active_sockets_) {
                for (auto it = sockets.begin(); it != sockets.end(); ) {
                    auto* ws = static_cast<uWS::WebSocket<false, true, collab::CollabSocketData>*>(*it);
                    auto* data = ws->getUserData();
                    if (data && (data->user_id == user_id || data->username == user_id)) {
                        sockets_to_close.push_back(*it);
                        it = sockets.erase(it);
                    } else {
                        ++it;
                    }
                }
            }
        }
        for (void* ptr : sockets_to_close) {
            auto* ws = static_cast<uWS::WebSocket<false, true, collab::CollabSocketData>*>(ptr);
            ws->close();
        }
    };

    if (loop_thread_id_ != std::thread::id{} && std::this_thread::get_id() == loop_thread_id_) {
        do_close();
    } else {
        loop->defer(std::move(do_close));
    }
}

} // namespace cme::server
