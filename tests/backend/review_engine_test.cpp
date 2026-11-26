#include "cme/server/server.hpp"
#include "cme/db/migration_runner.hpp"
#include "cme/auth/crypto_utils.hpp"
#include "cme/auth/admin_provider.hpp"
#include "cme/auth/session_manager.hpp"
#include "cme/storage/posix_storage_backend.hpp"
#include <cassert>
#include <iostream>
#include <fstream>
#include <sstream>
#include <thread>
#include <chrono>
#include <filesystem>
#include <cstdlib>
#include <vector>

namespace {

struct HttpResponse {
    int status_code{0};
    std::string headers;
    std::string body;
};

HttpResponse http_curl(
    const std::string& method,
    const std::string& url,
    const std::vector<std::string>& headers = {},
    const std::string& body = ""
) {
    std::string out_file = "/tmp/cme_review_curl_out.txt";
    std::filesystem::remove(out_file);

    std::ostringstream cmd;
    cmd << "curl -s -i -X " << method << " \"" << url << "\"";
    for (const auto& h : headers) {
        cmd << " -H \"" << h << "\"";
    }
    if (!body.empty()) {
        cmd << " -d '" << body << "'";
    }
    cmd << " > " << out_file;

    int ret = std::system(cmd.str().c_str());
    assert(ret == 0);

    std::ifstream in(out_file);
    assert(in.is_open());
    std::string raw((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    std::filesystem::remove(out_file);

    HttpResponse resp;
    size_t header_end = raw.find("\r\n\r\n");
    if (header_end == std::string::npos) {
        header_end = raw.find("\n\n");
        if (header_end != std::string::npos) {
            resp.headers = raw.substr(0, header_end);
            resp.body = raw.substr(header_end + 2);
        } else {
            resp.headers = raw;
        }
    } else {
        resp.headers = raw.substr(0, header_end);
        resp.body = raw.substr(header_end + 4);
    }

    std::istringstream hss(resp.headers);
    std::string http_ver;
    hss >> http_ver >> resp.status_code;

    return resp;
}

std::vector<nlohmann::json> read_events_file(const std::string& path) {
    std::vector<nlohmann::json> events;
    std::ifstream in(path);
    if (!in.is_open()) return events;
    std::string line;
    while (std::getline(in, line)) {
        if (!line.empty()) {
            try {
                events.push_back(nlohmann::json::parse(line));
            } catch (...) {}
        }
    }
    return events;
}

} // namespace

int main() {
    std::cout << "===============================================================\n";
    std::cout << "=== CME Review Engine & Real-Time Sync Test Suite (Step 3.4) ===\n";
    std::cout << "===============================================================\n";

    const std::string db_url = "postgresql://cme:secret@localhost:5432/cme_test";
    std::filesystem::path test_storage = std::filesystem::temp_directory_path() / "cme_review_test_storage";
    std::filesystem::remove_all(test_storage);
    std::string events_file = "/tmp/cme_review_events.jsonl";
    std::string ready_file = "/tmp/cme_review_events.ready";
    std::filesystem::remove(events_file);
    std::filesystem::remove(ready_file);

    auto pool = cme::db::ConnectionPool::create(db_url, 4);
    assert(pool != nullptr);

    // 1. Migrations
    std::cout << "\n[STEP 1] Running schema migrations on test database...\n";
    {
        auto conn = pool->acquire();
        assert(conn.has_value());
        auto mig_res = cme::db::MigrationRunner::apply_migrations(conn->get(), "migrations");
        assert(mig_res.has_value());
        std::cout << "  - Migrations validated.\n";
    }

    // 2. Seed Users & Document
    std::cout << "\n[STEP 2] Seeding test users (Alice, Bob) and document...\n";
    std::string alice_id;
    std::string bob_id;
    std::string doc_id;
    {
        auto conn = pool->acquire().value();
        pqxx::work tx(conn.get());

        std::string pw_hash = cme::auth::hash_password_bcrypt("secret123");

        // Alice (Admin)
        auto a_rows = tx.exec_params("SELECT id FROM users WHERE username = 'rev_alice';");
        if (a_rows.empty()) {
            auto ins = tx.exec_params(
                "INSERT INTO users (username, password_hash, display_name, avatar_color, is_system_admin) "
                "VALUES ('rev_alice', $1, 'Alice Admin', '#3b82f6', TRUE) RETURNING id;",
                pw_hash
            );
            alice_id = ins[0][0].as<std::string>();
        } else {
            alice_id = a_rows[0][0].as<std::string>();
        }

        // Bob (Reviewer)
        auto b_rows = tx.exec_params("SELECT id FROM users WHERE username = 'rev_bob';");
        if (b_rows.empty()) {
            auto ins = tx.exec_params(
                "INSERT INTO users (username, password_hash, display_name, avatar_color, is_system_admin) "
                "VALUES ('rev_bob', $1, 'Bob Reviewer', '#10b981', FALSE) RETURNING id;",
                pw_hash
            );
            bob_id = ins[0][0].as<std::string>();
        } else {
            bob_id = b_rows[0][0].as<std::string>();
        }

        // Document
        tx.exec("DELETE FROM documents WHERE fs_path = 'specs/review_flow.md';");
        auto d_rows = tx.exec_params(
            "INSERT INTO documents (fs_path, title, owner_user_id) "
            "VALUES ('specs/review_flow.md', 'Review Engine Specifications', $1::uuid) "
            "RETURNING id;",
            alice_id
        );
        doc_id = d_rows[0][0].as<std::string>();

        // Grant Bob COMMENT access to the document
        tx.exec_params(
            "INSERT INTO permissions (target_type, target_id, grantee_type, grantee_id, access_level) "
            "VALUES ('DOCUMENT', $1::uuid, 'USER', $2::uuid, 'COMMENT') "
            "ON CONFLICT DO NOTHING;",
            doc_id, bob_id
        );

        tx.commit();
        std::cout << "  - Seeded Alice (id: " << alice_id << ") and Bob (id: " << bob_id << ")\n";
        std::cout << "  - Seeded Document: " << doc_id << "\n";
    }

    // Write initial document to disk
    auto storage = std::make_shared<cme::storage::PosixStorageBackend>(test_storage);
    const std::string initial_content = "# Review Engine\n\nThis is the original text that needs review.\nHere is line three.\n";
    assert(storage->write_file("specs/review_flow.md", initial_content, true).has_value());

    // 3. Issue Session Tokens
    std::cout << "\n[STEP 3] Issuing session tokens...\n";
    std::filesystem::path admin_cfg = std::filesystem::temp_directory_path() / "cme_review_admin.txt";
    {
        std::ofstream out(admin_cfg);
        out << "rev_alice\n";
    }
    auto admin_prov = std::make_shared<cme::auth::FileAdminProvider>(admin_cfg.string());
    cme::auth::SessionManager session_mgr(pool, admin_prov);

    auto sess_alice = session_mgr.create_session(alice_id, 24, "127.0.0.1", "ReviewTest-Alice");
    assert(sess_alice.has_value());
    std::string alice_token = sess_alice->raw_token;

    auto sess_bob = session_mgr.create_session(bob_id, 24, "127.0.0.1", "ReviewTest-Bob");
    assert(sess_bob.has_value());
    std::string bob_token = sess_bob->raw_token;

    // 4. Start Server Daemon
    std::cout << "\n[STEP 4] Launching CME Server daemon on port 18095...\n";
    cme::config::AppConfig srv_cfg;
    srv_cfg.server.bind = "127.0.0.1";
    srv_cfg.server.port = 18095;
    srv_cfg.storage.root_path = test_storage.string();
    srv_cfg.database.url = db_url;
    srv_cfg.database.lease_enabled = false;
    srv_cfg.authz.admin_provider = "file";
    srv_cfg.authz.admin_file_path = admin_cfg.string();

    auto server = std::make_shared<cme::server::Server>(srv_cfg);
    std::thread server_thread([server]() {
        auto res = server->start();
        (void)res;
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    assert(server->review_service() != nullptr);
    std::string base_url = "http://127.0.0.1:18095";

    // 5. Connect WebSocket Review Event Listener
    std::cout << "\n[STEP 5] Spawning WebSocket Review Listener (Opcode 0x02)...\n";
    std::string listener_cmd = "python3 tests/ws_review_listener.py"
                               " --url ws://127.0.0.1:18095/ws/collab/" + doc_id +
                               " --token " + alice_token +
                               " --events-file " + events_file + " > /dev/null 2>&1 &";
    int ret = std::system(listener_cmd.c_str());
    assert(ret == 0);

    // Wait for listener to connect and write .ready file
    for (int i = 0; i < 40; ++i) {
        if (std::filesystem::exists(ready_file)) break;
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    assert(std::filesystem::exists(ready_file));
    std::cout << "  - WebSocket listener connected to room and listening for 0x02 frames.\n";

    // =========================================================================
    // 6. Threaded Comments Testing & Real-Time Broadcasting
    // =========================================================================
    std::cout << "\n[STEP 6] Testing Threaded Comments & Real-Time Event Fanout...\n";

    // 6.1 Bob creates anchored root comment
    std::string comment_id;
    {
        nlohmann::json body = {
            {"content", "This paragraph needs further clarification on concurrency."},
            {"anchor", {
                {"type", "text-quote"},
                {"exact", "original text that needs review"},
                {"prefix", "This is the "},
                {"suffix", ".\nHere is line three"}
            }}
        };
        auto resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + doc_id + "/comments",
            {"Content-Type: application/json", "Authorization: Bearer " + bob_token},
            body.dump()
        );
        assert(resp.status_code == 201);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.contains("id"));
        comment_id = json["id"].get<std::string>();
        assert(json["content"] == "This paragraph needs further clarification on concurrency.");
        assert(json["status"] == "OPEN");
        assert(json["author"]["username"] == "rev_bob");
        std::cout << "  - Created root comment (id: " << comment_id << ").\n";
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    auto events = read_events_file(events_file);
    assert(!events.empty());
    assert(events.back()["event"] == "COMMENT_CREATED");
    assert(events.back()["comment"]["id"] == comment_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received COMMENT_CREATED notification!\n";

    // 6.2 Alice posts a reply to Bob's comment
    std::string reply_id;
    {
        nlohmann::json body = {
            {"content", "Acknowledged, I will rephrase this section."}
        };
        auto resp = http_curl(
            "POST",
            base_url + "/api/v1/comments/" + comment_id + "/replies",
            {"Content-Type: application/json", "Authorization: Bearer " + alice_token},
            body.dump()
        );
        assert(resp.status_code == 201);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.contains("id"));
        reply_id = json["id"].get<std::string>();
        assert(json["parent_id"] == comment_id);
        assert(json["author"]["username"] == "rev_alice");
        std::cout << "  - Created reply (id: " << reply_id << ").\n";
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "COMMENT_REPLIED");
    assert(events.back()["parent_id"] == comment_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received COMMENT_REPLIED notification!\n";

    // 6.3 List comments (verifying reply nesting)
    {
        auto resp = http_curl(
            "GET",
            base_url + "/api/v1/documents/" + doc_id + "/comments",
            {"Authorization: Bearer " + bob_token}
        );
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.is_array());
        assert(json.size() == 1);
        assert(json[0]["id"] == comment_id);
        assert(json[0]["replies"].is_array());
        assert(json[0]["replies"].size() == 1);
        assert(json[0]["replies"][0]["id"] == reply_id);
        std::cout << "  [PASS] Threaded comment hierarchy verified (root with nested replies).\n";
    }

    // 6.4 Alice resolves comment thread
    {
        nlohmann::json body = {{"status", "RESOLVED"}};
        auto resp = http_curl(
            "PATCH",
            base_url + "/api/v1/comments/" + comment_id + "/status",
            {"Content-Type: application/json", "Authorization: Bearer " + alice_token},
            body.dump()
        );
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["status"] == "RESOLVED");
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "COMMENT_STATUS_CHANGED");
    assert(events.back()["status"] == "RESOLVED");
    std::cout << "  [PASS] WebSocket Opcode 0x02 received COMMENT_STATUS_CHANGED notification!\n";

    // 6.5 Bob edits his comment content
    {
        nlohmann::json body = {{"content", "This paragraph needs further clarification on concurrency and performance."}};
        auto resp = http_curl(
            "PATCH",
            base_url + "/api/v1/comments/" + comment_id,
            {"Content-Type: application/json", "Authorization: Bearer " + bob_token},
            body.dump()
        );
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["content"] == "This paragraph needs further clarification on concurrency and performance.");
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "COMMENT_UPDATED");
    assert(events.back()["comment"]["content"] == "This paragraph needs further clarification on concurrency and performance.");
    std::cout << "  [PASS] WebSocket Opcode 0x02 received COMMENT_UPDATED notification!\n";

    // =========================================================================
    // 7. Inline Suggestions Testing & Live CRDT Injection
    // =========================================================================
    std::cout << "\n[STEP 7] Testing Inline Edit Suggestions & Live CRDT Text Injection...\n";

    // 7.1 Bob submits edit suggestion
    std::string sug_id;
    {
        nlohmann::json body = {
            {"original_text", "original text that needs review"},
            {"suggested_text", "refined and accepted text"},
            {"anchor", {{"offset", 26}, {"length", 30}}}
        };
        auto resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + doc_id + "/suggestions",
            {"Content-Type: application/json", "Authorization: Bearer " + bob_token},
            body.dump()
        );
        assert(resp.status_code == 201);
        auto json = nlohmann::json::parse(resp.body);
        sug_id = json["id"].get<std::string>();
        assert(json["status"] == "PENDING");
        assert(json["author"]["username"] == "rev_bob");
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "SUGGESTION_CREATED");
    assert(events.back()["suggestion"]["id"] == sug_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received SUGGESTION_CREATED notification!\n";

    // 7.2 Submit a dummy suggestion and reject it
    std::string dummy_sug_id;
    {
        nlohmann::json body = {
            {"original_text", "line three"},
            {"suggested_text", "line four"}
        };
        auto resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + doc_id + "/suggestions",
            {"Content-Type: application/json", "Authorization: Bearer " + bob_token},
            body.dump()
        );
        assert(resp.status_code == 201);
        dummy_sug_id = nlohmann::json::parse(resp.body)["id"].get<std::string>();

        // Alice rejects it
        auto rej_resp = http_curl(
            "POST",
            base_url + "/api/v1/suggestions/" + dummy_sug_id + "/reject",
            {"Authorization: Bearer " + alice_token}
        );
        assert(rej_resp.status_code == 200);
        assert(nlohmann::json::parse(rej_resp.body)["status"] == "REJECTED");
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "SUGGESTION_REJECTED");
    assert(events.back()["suggestion_id"] == dummy_sug_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received SUGGESTION_REJECTED notification!\n";

    // 7.3 Alice accepts Bob's first suggestion -> CRDT text must be injected into room
    {
        auto acc_resp = http_curl(
            "POST",
            base_url + "/api/v1/suggestions/" + sug_id + "/accept",
            {"Authorization: Bearer " + alice_token}
        );
        assert(acc_resp.status_code == 200);
        auto json = nlohmann::json::parse(acc_resp.body);
        assert(json["status"] == "ACCEPTED");
        assert(!json["resolved_at"].is_null());
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "SUGGESTION_ACCEPTED");
    assert(events.back()["suggestion"]["id"] == sug_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received SUGGESTION_ACCEPTED notification!\n";

    // Verify live CRDT document content updated in DocumentRoom
    {
        auto room = server->room_manager()->get_room(doc_id);
        assert(room != nullptr);
        std::string converged_text = room->get_content();
        assert(converged_text.find("refined and accepted text") != std::string::npos);
        assert(converged_text.find("original text that needs review") == std::string::npos);
        assert(room->is_dirty());
        std::cout << "  [PASS] Live CRDT DocumentRoom updated with accepted suggestion text!\n"
                  << "    New content: " << converged_text.substr(0, 70) << "...\n";
    }

    // =========================================================================
    // 8. Action Item Tasks Testing
    // =========================================================================
    std::cout << "\n[STEP 8] Testing Action Item Tasks Checklist & Events...\n";

    std::string task_id;
    {
        nlohmann::json body = {
            {"description", "Update deployment diagram with replica nodes"},
            {"comment_id", comment_id},
            {"due_date", "2026-10-20T18:00:00Z"}
        };
        auto resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + doc_id + "/tasks",
            {"Content-Type: application/json", "Authorization: Bearer " + bob_token},
            body.dump()
        );
        assert(resp.status_code == 201);
        auto json = nlohmann::json::parse(resp.body);
        task_id = json["id"].get<std::string>();
        assert(json["description"] == "Update deployment diagram with replica nodes");
        assert(json["is_completed"] == false);
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "TASK_CREATED");
    assert(events.back()["task"]["id"] == task_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received TASK_CREATED notification!\n";

    // Alice completes the task
    {
        nlohmann::json body = {{"is_completed", true}};
        auto resp = http_curl(
            "PATCH",
            base_url + "/api/v1/tasks/" + task_id,
            {"Content-Type: application/json", "Authorization: Bearer " + alice_token},
            body.dump()
        );
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["is_completed"] == true);
        assert(!json["completed_at"].is_null());
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "TASK_TOGGLED" || events.back()["event"] == "TASK_UPDATED");
    assert(events.back()["task"]["is_completed"] == true);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received TASK_TOGGLED / TASK_UPDATED notification!\n";

    // Alice updates the task description and due date
    {
        nlohmann::json body = {
            {"description", "Clarify lock-free queuing in review specifications"},
            {"due_date", "2026-12-31T23:59:59Z"}
        };
        auto resp = http_curl(
            "PATCH",
            base_url + "/api/v1/tasks/" + task_id,
            {"Content-Type: application/json", "Authorization: Bearer " + alice_token},
            body.dump()
        );
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["description"] == "Clarify lock-free queuing in review specifications");
        assert(!json["due_date"].is_null());
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "TASK_UPDATED");
    assert(events.back()["task"]["description"] == "Clarify lock-free queuing in review specifications");
    std::cout << "  [PASS] WebSocket Opcode 0x02 received TASK_UPDATED notification!\n";

    // Delete comment
    {
        auto resp = http_curl(
            "DELETE",
            base_url + "/api/v1/comments/" + comment_id,
            {"Authorization: Bearer " + alice_token}
        );
        assert(resp.status_code == 200);
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "COMMENT_DELETED");
    assert(events.back()["comment_id"] == comment_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received COMMENT_DELETED notification!\n";

    // Verify comment is soft-deleted in database (retained with status 'DELETED')
    {
        pqxx::connection conn("postgresql://cme:secret@localhost:5432/cme_test");
        pqxx::work tx(conn);
        auto chk_rows = tx.exec_params(
            "SELECT status, content FROM comments WHERE id = $1::uuid;",
            comment_id
        );
        assert(!chk_rows.empty());
        assert(chk_rows[0][0].as<std::string>() == "DELETED");
        std::cout << "  [PASS] Database retains soft-deleted comment row with status 'DELETED'!\n";

        // Verify audit log has DELETE_COMMENT entry
        auto audit_rows = tx.exec_params(
            "SELECT action, result, details::text FROM audit_logs WHERE action = 'DELETE_COMMENT' AND document_id = $1::uuid ORDER BY id DESC LIMIT 1;",
            doc_id
        );
        assert(!audit_rows.empty());
        assert(audit_rows[0][0].as<std::string>() == "DELETE_COMMENT");
        assert(audit_rows[0][1].as<std::string>() == "SUCCESS");
        auto details = nlohmann::json::parse(audit_rows[0][2].as<std::string>());
        assert(details["comment_id"] == comment_id);
        std::cout << "  [PASS] Audit log contains DELETE_COMMENT entry with comment details!\n";
    }

    // Verify soft-deleted comment is excluded from document comments list
    {
        auto resp_list = http_curl(
            "GET",
            base_url + "/api/v1/documents/" + doc_id + "/comments",
            {"Authorization: Bearer " + alice_token}
        );
        assert(resp_list.status_code == 200);
        auto comm_list = nlohmann::json::parse(resp_list.body);
        for (const auto& c : comm_list) {
            assert(c["id"] != comment_id);
        }
        std::cout << "  [PASS] Soft-deleted comment is excluded from document comments list!\n";
    }

    // =========================================================================
    // 8.5 Explicit Archival of Comments and Suggestions
    // =========================================================================
    std::cout << "\n[STEP 8.5] Testing Comment & Suggestion Archival...\n";
    std::string archive_comment_id;
    {
        nlohmann::json body = {
            {"content", "This comment is slated for explicit archival."}
        };
        auto resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + doc_id + "/comments",
            {"Content-Type: application/json", "Authorization: Bearer " + bob_token},
            body.dump()
        );
        assert(resp.status_code == 201);
        archive_comment_id = nlohmann::json::parse(resp.body)["id"].get<std::string>();

        // Verify comment is listed
        auto list_resp1 = http_curl(
            "GET",
            base_url + "/api/v1/documents/" + doc_id + "/comments",
            {"Authorization: Bearer " + alice_token}
        );
        assert(list_resp1.status_code == 200);
        auto list_json1 = nlohmann::json::parse(list_resp1.body);
        bool found = false;
        for (const auto& c : list_json1) {
            if (c["id"] == archive_comment_id) found = true;
        }
        assert(found);

        // Archive the comment
        auto arch_resp = http_curl(
            "POST",
            base_url + "/api/v1/comments/" + archive_comment_id + "/archive",
            {"Authorization: Bearer " + alice_token}
        );
        assert(arch_resp.status_code == 200);
        auto arch_json = nlohmann::json::parse(arch_resp.body);
        assert(arch_json["status"] == "ARCHIVED");
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "COMMENT_ARCHIVED");
    assert(events.back()["comment_id"] == archive_comment_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received COMMENT_ARCHIVED notification!\n";

    // Verify archived comment is now omitted from default list_comments
    {
        auto list_resp2 = http_curl(
            "GET",
            base_url + "/api/v1/documents/" + doc_id + "/comments",
            {"Authorization: Bearer " + alice_token}
        );
        assert(list_resp2.status_code == 200);
        auto list_json2 = nlohmann::json::parse(list_resp2.body);
        bool found = false;
        for (const auto& c : list_json2) {
            if (c["id"] == archive_comment_id) found = true;
        }
        assert(!found);
        std::cout << "  [PASS] list_comments correctly excludes ARCHIVED comments.\n";
    }

    // Now test suggestion archival
    std::string archive_sug_id;
    {
        nlohmann::json body = {
            {"original_text", "foo"},
            {"suggested_text", "bar"}
        };
        auto resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + doc_id + "/suggestions",
            {"Content-Type: application/json", "Authorization: Bearer " + bob_token},
            body.dump()
        );
        assert(resp.status_code == 201);
        archive_sug_id = nlohmann::json::parse(resp.body)["id"].get<std::string>();

        // Verify suggestion is listed
        auto list_sug_resp1 = http_curl(
            "GET",
            base_url + "/api/v1/documents/" + doc_id + "/suggestions",
            {"Authorization: Bearer " + alice_token}
        );
        assert(list_sug_resp1.status_code == 200);
        auto list_sug_json1 = nlohmann::json::parse(list_sug_resp1.body);
        bool found = false;
        for (const auto& s : list_sug_json1) {
            if (s["id"] == archive_sug_id) found = true;
        }
        assert(found);

        // Archive suggestion
        auto arch_resp = http_curl(
            "POST",
            base_url + "/api/v1/suggestions/" + archive_sug_id + "/archive",
            {"Authorization: Bearer " + alice_token}
        );
        assert(arch_resp.status_code == 200);
        auto arch_json = nlohmann::json::parse(arch_resp.body);
        assert(arch_json["status"] == "ARCHIVED");
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    events = read_events_file(events_file);
    assert(events.back()["event"] == "SUGGESTION_ARCHIVED");
    assert(events.back()["suggestion_id"] == archive_sug_id);
    std::cout << "  [PASS] WebSocket Opcode 0x02 received SUGGESTION_ARCHIVED notification!\n";

    // Verify archived suggestion is omitted from default list_suggestions
    {
        auto list_sug_resp2 = http_curl(
            "GET",
            base_url + "/api/v1/documents/" + doc_id + "/suggestions",
            {"Authorization: Bearer " + alice_token}
        );
        assert(list_sug_resp2.status_code == 200);
        auto list_sug_json2 = nlohmann::json::parse(list_sug_resp2.body);
        bool found = false;
        for (const auto& s : list_sug_json2) {
            if (s["id"] == archive_sug_id) found = true;
        }
        assert(!found);
        std::cout << "  [PASS] list_suggestions correctly excludes ARCHIVED suggestions.\n";
    }

    // =========================================================================
    // 8.6 Participated Comments & Suggestions Dashboards with User Acknowledgements
    // =========================================================================
    std::cout << "\n[STEP 8.6] Testing Participated Comments & Suggestions Dashboards & User Acknowledgements...\n";
    {
        // 1. Create a fresh thread by Alice and reply by Bob
        auto r_c = http_curl("POST", base_url + "/api/v1/documents/" + doc_id + "/comments",
                             {"Authorization: Bearer " + alice_token, "Content-Type: application/json"},
                             R"({"content": "Main thread topic by Alice"})");
        assert(r_c.status_code == 201);
        auto c_json = nlohmann::json::parse(r_c.body);
        std::string thread_id = c_json["id"];

        auto r_rep = http_curl("POST", base_url + "/api/v1/comments/" + thread_id + "/replies",
                               {"Authorization: Bearer " + bob_token, "Content-Type: application/json"},
                               R"({"content": "Reply by Bob on Alice thread"})");
        assert(r_rep.status_code == 201);

        // 2. GET /api/v1/comments for Alice: must see the thread with Bob's reply
        auto r_alice_comments = http_curl("GET", base_url + "/api/v1/comments?status=active",
                                          {"Authorization: Bearer " + alice_token});
        assert(r_alice_comments.status_code == 200);
        auto alice_threads = nlohmann::json::parse(r_alice_comments.body);
        assert(!alice_threads.empty());
        bool found_thread = false;
        for (const auto& th : alice_threads) {
            if (th["id"] == thread_id) {
                found_thread = true;
                assert(th["document_title"] == "Review Engine Specifications");
                assert(th["replies"].size() >= 1);
                assert(th["is_acknowledged"] == false);
            }
        }
        assert(found_thread);

        // 3. GET /api/v1/comments for Bob: Bob also participated in this thread
        auto r_bob_comments = http_curl("GET", base_url + "/api/v1/comments?status=active",
                                        {"Authorization: Bearer " + bob_token});
        assert(r_bob_comments.status_code == 200);
        auto bob_threads = nlohmann::json::parse(r_bob_comments.body);
        bool bob_found = false;
        for (const auto& th : bob_threads) {
            if (th["id"] == thread_id) bob_found = true;
        }
        assert(bob_found);

        // 4. Resolve the thread: status -> "RESOLVED"
        auto r_res = http_curl("PATCH", base_url + "/api/v1/comments/" + thread_id + "/status",
                               {"Authorization: Bearer " + alice_token, "Content-Type: application/json"},
                               R"({"status": "RESOLVED"})");
        assert(r_res.status_code == 200);

        // 5. In active list, closed thread STILL appears because it is NOT yet ACKed by Alice
        auto r_alice_after_res = http_curl("GET", base_url + "/api/v1/comments?status=active",
                                           {"Authorization: Bearer " + alice_token});
        auto alice_threads2 = nlohmann::json::parse(r_alice_after_res.body);
        bool found_unack_closed = false;
        for (const auto& th : alice_threads2) {
            if (th["id"] == thread_id && th["status"] == "RESOLVED") {
                found_unack_closed = true;
            }
        }
        assert(found_unack_closed);

        // Count of unacknowledged closed comments for Alice is >= 1
        auto r_count = http_curl("GET", base_url + "/api/v1/comments/count",
                                 {"Authorization: Bearer " + alice_token});
        assert(r_count.status_code == 200);
        auto cnt_json = nlohmann::json::parse(r_count.body);
        assert(cnt_json["unacknowledged_count"].get<int>() >= 1);

        // 6. Alice ACKs the comment thread
        auto r_ack = http_curl("POST", base_url + "/api/v1/comments/" + thread_id + "/ack",
                               {"Authorization: Bearer " + alice_token});
        assert(r_ack.status_code == 200);

        // 7. In active list, thread no longer appears for Alice
        auto r_alice_after_ack = http_curl("GET", base_url + "/api/v1/comments?status=active",
                                           {"Authorization: Bearer " + alice_token});
        auto alice_threads3 = nlohmann::json::parse(r_alice_after_ack.body);
        for (const auto& th : alice_threads3) {
            assert(th["id"] != thread_id); // closed and ACKed, should not appear in active
        }

        // Thread DOES appear in "all" or "acknowledged" list with is_acknowledged = true
        auto r_alice_all = http_curl("GET", base_url + "/api/v1/comments?status=all",
                                     {"Authorization: Bearer " + alice_token});
        auto alice_threads_all = nlohmann::json::parse(r_alice_all.body);
        for (const auto& th : alice_threads_all) {
            if (th["id"] == thread_id) {
                assert(th["is_acknowledged"] == true);
            }
        }

        // Bob hasn't ACKed it yet, so it STILL appears in Bob's active list!
        auto r_bob_active = http_curl("GET", base_url + "/api/v1/comments?status=active",
                                      {"Authorization: Bearer " + bob_token});
        auto bob_threads_active = nlohmann::json::parse(r_bob_active.body);
        bool bob_still_sees = false;
        for (const auto& th : bob_threads_active) {
            if (th["id"] == thread_id) bob_still_sees = true;
        }
        assert(bob_still_sees);

        // Bob can ACK all
        auto r_bob_ackall = http_curl("POST", base_url + "/api/v1/comments/ack-all",
                                      {"Authorization: Bearer " + bob_token});
        assert(r_bob_ackall.status_code == 200);
        auto r_bob_after_ackall = http_curl("GET", base_url + "/api/v1/comments?status=active",
                                            {"Authorization: Bearer " + bob_token});
        auto bob_threads_after = nlohmann::json::parse(r_bob_after_ackall.body);
        for (const auto& th : bob_threads_after) {
            assert(th["id"] != thread_id);
        }

        std::cout << "  [PASS] Participated comments dashboard, order by activity, and user ACK verified.\n";

        // 8. Testing Suggestions Dashboard & User ACK
        auto r_suggs = http_curl("GET", base_url + "/api/v1/suggestions?status=all",
                                 {"Authorization: Bearer " + alice_token});
        assert(r_suggs.status_code == 200);
        auto suggs_all = nlohmann::json::parse(r_suggs.body);
        assert(!suggs_all.empty());
        assert(suggs_all[0]["document_title"] == "Review Engine Specifications");

        // ACK a suggestion
        std::string sug_id = suggs_all[0]["id"];
        auto r_sug_ack = http_curl("POST", base_url + "/api/v1/suggestions/" + sug_id + "/ack",
                                   {"Authorization: Bearer " + alice_token});
        assert(r_sug_ack.status_code == 200);

        // Suggestion ack-all
        auto r_sug_ackall = http_curl("POST", base_url + "/api/v1/suggestions/ack-all",
                                      {"Authorization: Bearer " + alice_token});
        assert(r_sug_ackall.status_code == 200);

        // Unacknowledged count should now be 0
        auto r_sug_cnt = http_curl("GET", base_url + "/api/v1/suggestions/count",
                                   {"Authorization: Bearer " + alice_token});
        assert(r_sug_cnt.status_code == 200);
        auto sug_cnt_json = nlohmann::json::parse(r_sug_cnt.body);
        assert(sug_cnt_json["unacknowledged_count"].get<int>() == 0);

        std::cout << "  [PASS] Suggestions dashboard and user ACK verified.\n";
    }

    // =========================================================================
    // 8.7 Testing Markdown Tasks Extraction, Reconcile, Dashboard Listing & In-File Toggling
    // =========================================================================
    std::cout << "\n[STEP 8.7] Testing Markdown Tasks Extraction, Reconcile, Dashboard Listing & In-File Toggling...\n";
    {
        // 1. Save document with markdown tasks
        std::string md_with_tasks =
            "# Sprint Tasks\n\n"
            "- [ ] Implement markdown task syncing @rev_alice due:2026-11-20\n"
            "- [x] Pre-existing completed task @rev_bob due:2026-11-05\n";

        nlohmann::json update_doc_body = {
            {"content", md_with_tasks}
        };

        auto r_put = http_curl(
            "PUT",
            base_url + "/api/v1/documents/" + doc_id,
            {"Authorization: Bearer " + alice_token, "Content-Type: application/json"},
            update_doc_body.dump()
        );
        assert(r_put.status_code == 200);

        // 2. Fetch tasks from Dashboard endpoint: GET /api/v1/tasks
        auto r_tasks = http_curl("GET", base_url + "/api/v1/tasks",
                                 {"Authorization: Bearer " + alice_token});
        assert(r_tasks.status_code == 200);
        auto all_tasks = nlohmann::json::parse(r_tasks.body);

        std::string syncing_task_id;
        bool found_syncing_task = false;
        bool found_completed_task = false;

        for (const auto& t : all_tasks) {
            if (t.contains("description") && t["description"] == "Implement markdown task syncing") {
                found_syncing_task = true;
                syncing_task_id = t["id"];
                assert(t["is_completed"] == false);
                assert(t["source"] == "markdown");
                assert(!t["assignee"].is_null());
                assert(t["assignee"]["username"] == "rev_alice");
                assert(!t["due_date"].is_null());
                assert(t["due_date"] == "2026-11-20");
            }
            if (t.contains("description") && t["description"] == "Pre-existing completed task") {
                found_completed_task = true;
                assert(t["is_completed"] == true);
                assert(t["source"] == "markdown");
                assert(!t["assignee"].is_null());
                assert(t["assignee"]["username"] == "rev_bob");
                assert(!t["due_date"].is_null());
                assert(t["due_date"] == "2026-11-05");
            }
        }
        assert(found_syncing_task);
        assert(found_completed_task);
        assert(!syncing_task_id.empty());

        // 3. Complete the task from Dashboard: PATCH /api/v1/tasks/:id with is_completed = true
        auto r_patch = http_curl(
            "PATCH",
            base_url + "/api/v1/tasks/" + syncing_task_id,
            {"Authorization: Bearer " + alice_token, "Content-Type: application/json"},
            R"({"is_completed": true})"
        );
        assert(r_patch.status_code == 200);
        auto patched_json = nlohmann::json::parse(r_patch.body);
        assert(patched_json["is_completed"] == true);

        // 4. Verify markdown file content was updated to "- [x] Implement markdown task syncing..."
        auto r_get_doc = http_curl("GET", base_url + "/api/v1/documents/" + doc_id,
                                   {"Authorization: Bearer " + alice_token});
        assert(r_get_doc.status_code == 200);
        auto doc_json = nlohmann::json::parse(r_get_doc.body);
        std::string updated_content = doc_json["content"];
        assert(updated_content.find("- [x] Implement markdown task syncing @rev_alice due:2026-11-20") != std::string::npos);

        // 5. Uncheck the task from Dashboard: PATCH /api/v1/tasks/:id with is_completed = false
        auto r_uncheck = http_curl(
            "PATCH",
            base_url + "/api/v1/tasks/" + syncing_task_id,
            {"Authorization: Bearer " + alice_token, "Content-Type: application/json"},
            R"({"is_completed": false})"
        );
        assert(r_uncheck.status_code == 200);
        assert(nlohmann::json::parse(r_uncheck.body)["is_completed"] == false);

        // 6. Verify markdown file content reverted to "- [ ] Implement markdown task syncing..."
        auto r_get_doc2 = http_curl("GET", base_url + "/api/v1/documents/" + doc_id,
                                    {"Authorization: Bearer " + alice_token});
        assert(r_get_doc2.status_code == 200);
        std::string reverted_content = nlohmann::json::parse(r_get_doc2.body)["content"];
        assert(reverted_content.find("- [ ] Implement markdown task syncing @rev_alice due:2026-11-20") != std::string::npos);

        std::cout << "  [PASS] Markdown tasks extracted, reconciled, listed in dashboard, and toggled in-file successfully.\n";
    }

    // =========================================================================
    // 8.8 Testing LLM Attribution for Comments, Replies, and Suggestions
    // =========================================================================
    std::cout << "\n[STEP 8.8] Testing LLM Attribution for Comments, Replies, and Suggestions...\n";
    {
        // 1. Create a root comment with llm_model
        std::string llm_comment_id;
        {
            nlohmann::json body = {
                {"content", "LLM review comment on architecture"},
                {"llm_model", "gpt-4o"}
            };
            auto resp = http_curl(
                "POST",
                base_url + "/api/v1/documents/" + doc_id + "/comments",
                {"Content-Type: application/json", "Authorization: Bearer " + alice_token},
                body.dump()
            );
            assert(resp.status_code == 201);
            auto j = nlohmann::json::parse(resp.body);
            assert(j.contains("llm_model") && j["llm_model"] == "gpt-4o");
            assert(j.contains("llm") && j["llm"] == "gpt-4o");
            llm_comment_id = j["id"].get<std::string>();
            std::cout << "  - Root comment with llm_model created.\n";
        }

        // 2. Create a root comment without llm_model (human user from UI)
        std::string human_comment_id;
        {
            nlohmann::json body = {
                {"content", "Human review comment from UI"}
            };
            auto resp = http_curl(
                "POST",
                base_url + "/api/v1/documents/" + doc_id + "/comments",
                {"Content-Type: application/json", "Authorization: Bearer " + alice_token},
                body.dump()
            );
            assert(resp.status_code == 201);
            auto j = nlohmann::json::parse(resp.body);
            assert(j.contains("llm_model") && j["llm_model"].is_null());
            assert(j.contains("llm") && j["llm"].is_null());
            human_comment_id = j["id"].get<std::string>();
            std::cout << "  - Human root comment without llm_model created (null).\n";
        }

        // 3. Create a reply using "llm" property alias
        {
            nlohmann::json body = {
                {"content", "LLM reply with suggested fix"},
                {"llm", "claude-3-5-sonnet"}
            };
            auto resp = http_curl(
                "POST",
                base_url + "/api/v1/comments/" + llm_comment_id + "/replies",
                {"Content-Type: application/json", "Authorization: Bearer " + bob_token},
                body.dump()
            );
            assert(resp.status_code == 201);
            auto j = nlohmann::json::parse(resp.body);
            assert(j.contains("llm_model") && j["llm_model"] == "claude-3-5-sonnet");
            assert(j.contains("llm") && j["llm"] == "claude-3-5-sonnet");
            std::cout << "  - Comment reply with llm alias created.\n";
        }

        // 4. Create a suggestion with llm_model
        std::string llm_sug_id;
        {
            nlohmann::json body = {
                {"original_text", "concurrency"},
                {"suggested_text", "parallelism"},
                {"llm_model", "gemini-1.5-pro"}
            };
            auto resp = http_curl(
                "POST",
                base_url + "/api/v1/documents/" + doc_id + "/suggestions",
                {"Content-Type: application/json", "Authorization: Bearer " + alice_token},
                body.dump()
            );
            assert(resp.status_code == 201);
            auto j = nlohmann::json::parse(resp.body);
            assert(j.contains("llm_model") && j["llm_model"] == "gemini-1.5-pro");
            assert(j.contains("llm") && j["llm"] == "gemini-1.5-pro");
            llm_sug_id = j["id"].get<std::string>();
            std::cout << "  - Suggestion with llm_model created.\n";
        }

        // 5. Create a suggestion without llm_model (human user)
        {
            nlohmann::json body = {
                {"original_text", "foo"},
                {"suggested_text", "bar"}
            };
            auto resp = http_curl(
                "POST",
                base_url + "/api/v1/documents/" + doc_id + "/suggestions",
                {"Content-Type: application/json", "Authorization: Bearer " + alice_token},
                body.dump()
            );
            assert(resp.status_code == 201);
            auto j = nlohmann::json::parse(resp.body);
            assert(j.contains("llm_model") && j["llm_model"].is_null());
            assert(j.contains("llm") && j["llm"].is_null());
            std::cout << "  - Human suggestion without llm_model created (null).\n";
        }

        // 6. Verify GET comments returns llm_model
        {
            auto resp = http_curl(
                "GET",
                base_url + "/api/v1/documents/" + doc_id + "/comments",
                {"Authorization: Bearer " + alice_token}
            );
            assert(resp.status_code == 200);
            auto comments = nlohmann::json::parse(resp.body);
            bool found_llm = false;
            bool found_human = false;
            for (const auto& c : comments) {
                if (c["id"] == llm_comment_id) {
                    assert(c["llm_model"] == "gpt-4o");
                    assert(!c["replies"].empty());
                    assert(c["replies"][0]["llm_model"] == "claude-3-5-sonnet");
                    found_llm = true;
                }
                if (c["id"] == human_comment_id) {
                    assert(c["llm_model"].is_null());
                    found_human = true;
                }
            }
            assert(found_llm);
            assert(found_human);
            std::cout << "  - Verified GET /api/v1/documents/:id/comments preserves llm_model metadata.\n";
        }

        // 7. Verify GET suggestions returns llm_model
        {
            auto resp = http_curl(
                "GET",
                base_url + "/api/v1/documents/" + doc_id + "/suggestions",
                {"Authorization: Bearer " + alice_token}
            );
            assert(resp.status_code == 200);
            auto suggs = nlohmann::json::parse(resp.body);
            bool found_llm_sug = false;
            for (const auto& s : suggs) {
                if (s["id"] == llm_sug_id) {
                    assert(s["llm_model"] == "gemini-1.5-pro");
                    found_llm_sug = true;
                }
            }
            assert(found_llm_sug);
            std::cout << "  - Verified GET /api/v1/documents/:id/suggestions preserves llm_model metadata.\n";
        }

        std::cout << "  [PASS] LLM attribution for comments, replies, and suggestions verified.\n";
    }

    // =========================================================================
    // 9. Teardown & Cleanup
    // =========================================================================
    std::cout << "\n[STEP 9] Terminating listener and server daemon...\n";
    std::system("pkill -f ws_review_listener.py || true");
    server->stop();
    if (server_thread.joinable()) {
        server_thread.join();
    }

    std::filesystem::remove(events_file);
    std::filesystem::remove(ready_file);
    std::filesystem::remove(admin_cfg);
    std::filesystem::remove_all(test_storage);

    // Clean up test database records
    try {
        pqxx::connection conn(db_url);
        pqxx::work clean_tx(conn);
        clean_tx.exec("DELETE FROM documents WHERE fs_path = 'specs/review_flow.md';");
        clean_tx.exec("DELETE FROM users WHERE username IN ('rev_alice', 'rev_bob');");
        clean_tx.commit();
    } catch (...) {}

    std::cout << "\n===============================================================\n";
    std::cout << "=== ALL REVIEW ENGINE & REAL-TIME TESTS PASSED (100% OK)     ===\n";
    std::cout << "===============================================================\n";

    return 0;
}
