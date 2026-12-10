#include "cme/collab/persistence_worker.hpp"
#include "cme/document/document_service.hpp"
#include "cme/common.hpp"
#include <iostream>

namespace cme::collab {

PersistenceWorker::PersistenceWorker(
    std::shared_ptr<RoomManager> room_manager,
    std::shared_ptr<storage::IStorageBackend> storage,
    std::shared_ptr<db::ConnectionPool> db_pool,
    PersistenceConfig config
) : room_manager_(std::move(room_manager)),
    storage_(std::move(storage)),
    db_pool_(std::move(db_pool)),
    config_(config) {}

PersistenceWorker::~PersistenceWorker() {
    stop();
}

void PersistenceWorker::start() {
    if (is_running_.exchange(true)) {
        return;
    }
    worker_thread_ = std::thread(&PersistenceWorker::worker_loop, this);
}

void PersistenceWorker::stop() {
    if (is_running_.exchange(false)) {
        {
            std::lock_guard<std::mutex> lock(cv_mutex_);
            cv_.notify_all();
        }
        if (worker_thread_.joinable()) {
            worker_thread_.join();
        }
        flush_all_dirty();
    }
}

void PersistenceWorker::track_flush_failure(const std::string& doc_id) {
    if (doc_id.empty()) return;
    std::lock_guard lock(failed_mutex_);
    // Preserve the first failure timestamp across retries so grace-window escalation is accurate.
    failed_flush_rooms_.try_emplace(doc_id, std::chrono::steady_clock::now());
}

void PersistenceWorker::track_flush_success(const std::string& doc_id) {
    if (doc_id.empty()) return;
    std::lock_guard lock(failed_mutex_);
    failed_flush_rooms_.erase(doc_id);
}

void PersistenceWorker::clear_flush_failure(const std::string& doc_id) {
    track_flush_success(doc_id);
}

std::vector<std::string> PersistenceWorker::failed_flush_rooms() const {
    std::lock_guard lock(failed_mutex_);
    std::vector<std::string> result;
    result.reserve(failed_flush_rooms_.size());
    for (const auto& [doc_id, _] : failed_flush_rooms_) {
        result.push_back(doc_id);
    }
    return result;
}

std::optional<std::chrono::milliseconds> PersistenceWorker::oldest_failed_flush_age() const {
    std::lock_guard lock(failed_mutex_);
    if (failed_flush_rooms_.empty()) {
        return std::nullopt;
    }
    auto now = std::chrono::steady_clock::now();
    auto oldest = failed_flush_rooms_.begin()->second;
    for (const auto& [_, first_failed_at] : failed_flush_rooms_) {
        if (first_failed_at < oldest) {
            oldest = first_failed_at;
        }
    }
    auto age = std::chrono::duration_cast<std::chrono::milliseconds>(now - oldest);
    return age.count() < 0 ? std::chrono::milliseconds(0) : age;
}

Result<void> PersistenceWorker::flush_room(DocumentRoom& room) {
    if (!storage_) {
        std::cerr << "[ERROR] [SAVE] Failed to save document " << room.document_id()
                  << ": storage backend unavailable\n";
        track_flush_failure(room.document_id());
        return std::unexpected(ErrorCode::IoError);
    }

    std::string fs_path = room.fs_path();
    if (db_pool_ && !room.document_id().empty()) {
        try {
            auto conn_res = db_pool_->acquire();
            if (conn_res.has_value()) {
                pqxx::work tx(conn_res->get());
                pqxx::result r;
                if (is_valid_uuid(room.document_id())) {
                    r = tx.exec_params(
                        "SELECT fs_path FROM documents WHERE id = $1::uuid;",
                        room.document_id()
                    );
                    if (r.empty()) {
                        std::cout << "[WARN] [ROOM] PersistenceWorker refusing to flush deleted document "
                                  << room.document_id() << " (fs_path: '" << fs_path << "'). Evicting room.\n";
                        room.mark_clean();
                        track_flush_success(room.document_id());
                        if (room_manager_) {
                            room_manager_->remove_room(room.document_id());
                        }
                        return {};
                    }
                } else if (fs_path.empty()) {
                    r = tx.exec_params(
                        "SELECT fs_path FROM documents WHERE fs_path = $1 LIMIT 1;",
                        room.document_id()
                    );
                }

                if (!r.empty() && fs_path.empty() && !r[0][0].is_null()) {
                    std::string recovered = r[0][0].as<std::string>();
                    if (!recovered.empty()) {
                        room.set_fs_path(recovered);
                        fs_path = recovered;
                        std::cout << "[INFO] PersistenceWorker recovered fs_path '" << fs_path
                                  << "' for room " << room.document_id() << " from database.\n";
                    }
                }
            }
        } catch (const std::exception& e) {
            std::cerr << "[ERROR] PersistenceWorker failed to query DB for fs_path of room "
                      << room.document_id() << ": " << e.what() << "\n";
        }
    }

    if (fs_path.empty()) {
        std::cerr << "[ERROR] [SAVE] Failed to save document " << room.document_id()
                  << ": fs_path is empty and cannot be resolved.\n";
        track_flush_failure(room.document_id());
        return std::unexpected(ErrorCode::InvalidArgument);
    }

    auto snapshot = room.take_persistence_snapshot();

    // Determine bundle path
    bool is_bundle = storage_->is_bundle(fs_path).value_or(false);
    std::string content_file = is_bundle ? (fs_path + "/index.md") : fs_path;

    // 1. Atomic write to active content storage
    auto write_res = storage_->write_file(content_file, snapshot.content, true);
    if (!write_res.has_value()) {
        std::cerr << "[ERROR] [SAVE] Failed to save document " << room.document_id()
                  << " to '" << content_file << "': " << to_string(write_res.error()) << "\n";
        track_flush_failure(room.document_id());
        return write_res;
    }

    // 2. Persist binary CRDT state
    auto crdt_res = storage_->save_crdt_state(room.document_id(), snapshot.crdt_state);
    if (!crdt_res.has_value()) {
        std::cerr << "[WARN] PersistenceWorker failed to save CRDT state for: " << room.document_id() << "\n";
    }

    // 3. Create date-partitioned snapshot
    if (config_.enable_snapshots) {
        auto snap_res = storage_->create_snapshot(content_file, snapshot.content);
        if (snap_res.has_value()) {
            total_snapshots_++;
        } else {
            std::cerr << "[WARN] PersistenceWorker failed to create snapshot for: " << content_file << "\n";
        }
    }

    // 4. Update PostgreSQL updated_at timestamp & record revision
    if (db_pool_ && !room.document_id().empty() && is_valid_uuid(room.document_id())) {
        auto conn_res = db_pool_->acquire();
        if (conn_res.has_value()) {
            try {
                pqxx::work tx(conn_res->get());
                tx.exec_params(
                    "UPDATE documents SET updated_at = NOW() WHERE id = $1::uuid;",
                    room.document_id()
                );

                // Check latest revision content
                auto rev_rows = tx.exec_params(
                    "SELECT revision_number, content FROM document_revisions "
                    "WHERE document_id = $1::uuid ORDER BY revision_number DESC LIMIT 1;",
                    room.document_id()
                );

                bool needs_rev = true;
                int next_rev = 1;
                if (!rev_rows.empty()) {
                    std::string last_content = rev_rows[0][1].as<std::string>();
                    if (last_content == snapshot.content) {
                        needs_rev = false;
                    } else {
                        next_rev = rev_rows[0][0].as<int>() + 1;
                    }
                }

                if (needs_rev) {
                    auto editors = room.get_and_clear_recent_editors();
                    std::string author_str = "Collaborator";
                    if (!editors.empty()) {
                        std::string combined;
                        for (size_t i = 0; i < editors.size(); ++i) {
                            if (i > 0) combined += ", ";
                            combined += editors[i];
                        }
                        author_str = std::move(combined);
                    }
                    std::string author_id_str = room.last_editor_id();

                    if (!author_id_str.empty() && is_valid_uuid(author_id_str)) {
                        tx.exec_params(
                            "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content) "
                            "VALUES ($1::uuid, $2, $3::uuid, $4, $5);",
                            room.document_id(), next_rev, author_id_str, author_str, snapshot.content
                        );
                    } else {
                        tx.exec_params(
                            "INSERT INTO document_revisions (document_id, revision_number, author_id, author_name, content) "
                            "VALUES ($1::uuid, $2, NULL, $3, $4);",
                            room.document_id(), next_rev, author_str, snapshot.content
                        );
                    }

                    // Reconcile document mentions with database
                    document::DocumentService::reconcile_document_mentions(
                        tx, room.document_id(), author_id_str, snapshot.content
                    );

                    // Reconcile document tags with database
                    document::DocumentService::reconcile_document_tags(
                        tx, room.document_id(), snapshot.content
                    );

                    // Reconcile document tasks with database
                    document::DocumentService::reconcile_document_tasks(
                        tx, room.document_id(), snapshot.content
                    );

                    // Reconcile document links with database
                    document::DocumentService::reconcile_document_links(
                        tx, room.document_id(), snapshot.content
                    );

                    // Reconcile document search index with database
                    document::DocumentService::reconcile_document_search_index(
                        tx, room.document_id(), snapshot.content
                    );
                }
                tx.commit();
            } catch (const std::exception& e) {
                std::cerr << "[WARN] Failed to record revision during persistence: " << e.what() << "\n";
            }
        }
    }

    // 5. Mark room clean up to the snapshot sequence and clear flush failure
    room.mark_clean(snapshot.sequence);
    track_flush_success(room.document_id());
    total_flushes_++;
    std::cout << "[INFO] [SAVE] Successfully saved document " << room.document_id()
              << " to '" << content_file << "' (sequence: " << snapshot.sequence
              << ", " << snapshot.content.size() << " bytes)\n";
    return {};
}

size_t PersistenceWorker::flush_all_dirty() {
    if (!room_manager_) return 0;
    auto dirty_rooms = room_manager_->get_dirty_rooms();
    size_t flushed = 0;
    for (auto& room : dirty_rooms) {
        if (room && room->is_dirty()) {
            auto res = flush_room(*room);
            if (res.has_value()) {
                flushed++;
            }
        }
    }
    return flushed;
}

void PersistenceWorker::worker_loop() {
    while (is_running_) {
        {
            std::unique_lock<std::mutex> lock(cv_mutex_);
            cv_.wait_for(lock, config_.check_interval, [this]() {
                return !is_running_.load();
            });
        }

        if (!is_running_) break;

        if (paused_predicate_ && paused_predicate_()) continue;

        if (!room_manager_) continue;

        auto now = std::chrono::system_clock::now();
        auto all_rooms = room_manager_->get_all_rooms();
        std::vector<std::string> to_evict;

        for (auto& room : all_rooms) {
            if (!room) continue;

            // 1. Check debounced flush conditions
            if (room->is_dirty()) {
                auto idle_dur = std::chrono::duration_cast<std::chrono::milliseconds>(now - room->last_edit_time());
                auto flush_dur = std::chrono::duration_cast<std::chrono::milliseconds>(now - room->last_flush_time());

                if (idle_dur >= config_.idle_delay || flush_dur >= config_.max_interval) {
                    flush_room(*room);
                }
            }

            // 2. Check room eviction conditions
            if (config_.auto_evict_idle_rooms && room->peer_count() == 0) {
                // If a client connection is currently pending, skip eviction
                if (room->has_pending_connection()) {
                    auto pending_dur = std::chrono::duration_cast<std::chrono::seconds>(now - room->created_at());
                    if (pending_dur < std::chrono::seconds(60)) {
                        continue;
                    }
                }

                // If room has never had any connected peers, grant a grace period of 60 seconds
                if (!room->has_had_peers()) {
                    auto age = std::chrono::duration_cast<std::chrono::seconds>(now - room->created_at());
                    if (age < std::chrono::seconds(60)) {
                        continue;
                    }
                }

                // If room has had peers, ensure idle delay has passed
                if (room->has_had_peers()) {
                    auto idle_dur = std::chrono::duration_cast<std::chrono::milliseconds>(now - room->last_edit_time());
                    if (idle_dur < config_.idle_delay) {
                        continue;
                    }
                }

                // If still dirty after idle window, flush it before eviction
                if (room->is_dirty()) {
                    auto idle_dur = std::chrono::duration_cast<std::chrono::milliseconds>(now - room->last_edit_time());
                    if (idle_dur >= config_.idle_delay) {
                        flush_room(*room);
                    }
                }

                // If clean and has 0 peers, schedule eviction
                if (!room->is_dirty() && room->peer_count() == 0) {
                    to_evict.push_back(room->document_id());
                }
            }
        }

        // Execute room evictions
        for (const auto& doc_id : to_evict) {
            auto r = room_manager_->get_room(doc_id);
            if (r && r->peer_count() == 0 && !r->is_dirty()) {
                if (room_manager_->remove_room(doc_id)) {
                    total_evictions_++;
                }
            }
        }
    }
}

} // namespace cme::collab
