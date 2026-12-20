#include "cme/document/document_service.hpp"
#include "cme/storage/posix_storage_backend.hpp"
#include "cme/auth/crypto_utils.hpp"
#include "cme/auth/session_manager.hpp"
#include "cme/db/migration_runner.hpp"
#include "cme/server/server.hpp"
#include <cassert>
#include <iostream>
#include <fstream>
#include <sstream>
#include <thread>
#include <chrono>
#include <filesystem>
#include <cstdlib>
#include <nlohmann/json.hpp>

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
    static std::atomic<uint64_t> s_curl_id{0};
    std::string out_file = "/tmp/cme_doc_test_curl_out_" + std::to_string(s_curl_id.fetch_add(1)) + ".txt";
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
    if (hss >> http_ver >> resp.status_code) {
        // Parsed
    }

    return resp;
}

} // namespace

int main() {
    std::cout << "========================================================\n";
    std::cout << "=== CME Document & Workspace Tree REST API Test Suite ===\n";
    std::cout << "========================================================\n";

    const std::string db_url = "postgresql://cme:secret@localhost:5432/cme_test";
    auto pool = cme::db::ConnectionPool::create(db_url, 4);
    assert(pool != nullptr);

    auto conn_res = pool->acquire();
    assert(conn_res.has_value());
    auto mig_res = cme::db::MigrationRunner::apply_migrations(conn_res->get(), "migrations");
    assert(mig_res.has_value());

    // Clean & Seed test user & team
    std::string user_id;
    std::string team_id;
    {
        pqxx::work tx(conn_res->get());
        tx.exec("DELETE FROM documents WHERE fs_path LIKE 'guides/%' OR fs_path LIKE 'docs/%' OR fs_path LIKE 'specs/%' OR fs_path LIKE 'ops_dir/%' OR fs_path LIKE 'production_ops/%' OR fs_path LIKE 'standard_folder/%' OR fs_path LIKE 'Highway%';");
        tx.exec("DELETE FROM directory_metadata WHERE directory_path LIKE 'ops_dir%' OR directory_path LIKE 'production_ops%' OR directory_path LIKE 'standard_folder%' OR directory_path LIKE 'Highway%';");
        tx.exec("DELETE FROM permissions WHERE directory_path LIKE 'ops_dir%' OR directory_path LIKE 'production_ops%' OR directory_path LIKE 'standard_folder%' OR directory_path LIKE 'Highway%' OR (target_type = 'DIRECTORY' AND COALESCE(directory_path, '') = '');");
        tx.exec("DELETE FROM users WHERE username = 'doc_author';");
        tx.exec("DELETE FROM teams WHERE name = 'doc_reviewers_team';");
        std::string pw_hash = cme::auth::hash_password_bcrypt("pass123", 10);
        auto res = tx.exec_params(
            "INSERT INTO users (username, password_hash, display_name, is_system_admin) "
            "VALUES ('doc_author', $1, 'Doc Author', TRUE) "
            "RETURNING id;",
            pw_hash
        );
        user_id = res[0][0].as<std::string>();
        auto t_res = tx.exec_params(
            "INSERT INTO teams (name, description) VALUES ('doc_reviewers_team', 'Reviewers Team') RETURNING id;"
        );
        team_id = t_res[0][0].as<std::string>();
        tx.commit();
    }

    cme::auth::UserIdentity author_user{
        .user_id = user_id,
        .username = "doc_author",
        .display_name = "Doc Author",
        .is_system_admin = true
    };

    std::filesystem::path test_storage = std::filesystem::temp_directory_path() / "cme_doc_service_test_storage";
    std::filesystem::remove_all(test_storage);
    auto storage = std::make_shared<cme::storage::PosixStorageBackend>(test_storage.string());

    // -------------------------------------------------------------------------
    // 1. DocumentService Direct Unit Tests
    // -------------------------------------------------------------------------
    std::cout << "\n[TEST 1] Testing DocumentService direct operations...\n";
    cme::document::DocumentService doc_service(pool, storage);
    std::string created_doc_id;
    {
        // 1.1 Create document
        cme::document::CreateDocumentRequest create_req{
            .path = "guides/intro.md",
            .content = "# Intro\nHello world",
            .title = "Intro",
            .is_bundle = false,
            .number_headers = true
        };
        auto create_res = doc_service.create_document(create_req, author_user);
        assert(create_res.has_value());
        auto doc = create_res.value();
        assert(!doc.id.empty());
        assert(doc.path == "guides/intro.md");
        assert(doc.title == "Intro");
        assert(doc.number_headers == true);
        created_doc_id = doc.id;

        // Verify physical file on disk
        auto read_disk = storage->read_file("guides/intro.md");
        assert(read_disk.has_value());
        assert(read_disk.value() == "# Intro\nHello world");
        std::cout << "  - Document creation on disk & DB verified.\n";

        // 1.2 Get by ID
        auto by_id_res = doc_service.get_document_by_id(created_doc_id, author_user);
        assert(by_id_res.has_value());
        assert(by_id_res.value().content == "# Intro\nHello world");
        assert(by_id_res.value().number_headers == true);
        std::cout << "  - Document retrieval by UUID verified.\n";

        // 1.3 Get by Path
        auto by_path_res = doc_service.get_document_by_path("guides/intro.md", author_user);
        assert(by_path_res.has_value());
        assert(by_path_res.value().id == created_doc_id);
        assert(by_path_res.value().number_headers == true);
        std::cout << "  - Document lookup by relative path verified.\n";

        // 1.4 Get raw
        auto raw_res = doc_service.get_document_raw(created_doc_id, author_user);
        assert(raw_res.has_value());
        assert(raw_res.value() == "# Intro\nHello world");
        std::cout << "  - Raw markdown streaming verified.\n";

        // 1.5 Update document
        auto up_res = doc_service.update_document(created_doc_id, "# Intro\nUpdated text", "New Intro", author_user, false);
        assert(up_res.has_value());
        assert(up_res.value().content == "# Intro\nUpdated text");
        assert(up_res.value().title == "New Intro");
        assert(up_res.value().number_headers == false);
        auto disk_updated = storage->read_file("guides/intro.md");
        assert(disk_updated.value() == "# Intro\nUpdated text");
        std::cout << "  - Document content update verified.\n";

        // 1.6 Move document
        auto move_res = doc_service.move_document(created_doc_id, "guides/getting-started.md", author_user);
        assert(move_res.has_value());
        assert(move_res.value().path == "guides/getting-started.md");
        assert(!storage->exists("guides/intro.md").value());
        assert(storage->exists("guides/getting-started.md").value());
        std::cout << "  - Document move/rename in storage and DB verified.\n";

        // 1.7 Asset upload & read
        auto asset_up = doc_service.upload_asset(created_doc_id, "diagram.png", "FAKE_PNG_BINARY_BYTES", author_user);
        assert(asset_up.has_value());
        assert(storage->exists("guides/images/diagram.png").value());
        auto asset_read = doc_service.read_asset(created_doc_id, "diagram.png", author_user);
        assert(asset_read.has_value());
        assert(asset_read.value() == "FAKE_PNG_BINARY_BYTES");
        std::cout << "  - Asset upload and read verified.\n";

        // 1.8 Create bundle document
        cme::document::CreateDocumentRequest bundle_req{
            .path = "docs/architecture.bundle",
            .content = "# Architecture\nBundle index",
            .title = "Architecture",
            .is_bundle = true
        };
        auto bundle_res = doc_service.create_document(bundle_req, author_user);
        assert(bundle_res.has_value());
        assert(bundle_res.value().is_bundle);
        assert(storage->exists("docs/architecture.bundle/index.md").value());
        assert(storage->is_bundle("docs/architecture.bundle").value());
        std::cout << "  - Document bundle creation and SAL detection verified.\n";

        // 1.9 Workspace tree
        auto tree_res = doc_service.get_workspace_tree(author_user);
        assert(tree_res.has_value());
        assert(tree_res.value().is_array());
        assert(tree_res.value().size() >= 2);
        std::cout << "  - Workspace tree recursive resolution verified.\n";

        // 1.10 Soft-delete document
        auto del_res = doc_service.delete_document(created_doc_id, author_user);
        assert(del_res.has_value());
        assert(!del_res.value().empty());
        assert(!storage->exists("guides/getting-started.md").value());
        auto not_found = doc_service.get_document_by_id(created_doc_id, author_user);
        assert(!not_found.has_value() && not_found.error() == cme::ErrorCode::NotFound);
        std::cout << "  - Soft-delete to trash and database purge verified.\n";

        // 1.11 Root Permission Enforcement & EVERYONE ACL (Issues #15 & #16)
        std::string regular_user_id;
        {
            auto conn_r = pool->acquire();
            assert(conn_r.has_value());
            pqxx::work u_tx(conn_r->get());
            u_tx.exec("DELETE FROM documents WHERE fs_path = 'root_test_doc.md';");
            u_tx.exec("DELETE FROM permissions WHERE target_type = 'DIRECTORY' AND COALESCE(directory_path, '') = '';");
            u_tx.exec("DELETE FROM users WHERE username = 'regular_joe';");
            std::string pw_hash = cme::auth::hash_password_bcrypt("pass123", 10);
            auto r = u_tx.exec_params(
                "INSERT INTO users (username, password_hash, display_name, is_system_admin) "
                "VALUES ('regular_joe', $1, 'Regular Joe', FALSE) RETURNING id;",
                pw_hash
            );
            regular_user_id = r[0][0].as<std::string>();
            u_tx.commit();
        }

        cme::auth::UserIdentity regular_user{
            .user_id = regular_user_id,
            .username = "regular_joe",
            .display_name = "Regular Joe",
            .is_system_admin = false
        };
        // By default without root permissions, regular user cannot create at root
        cme::document::CreateDocumentRequest root_doc_req{
            .path = "root_test_doc.md",
            .content = "# Root Doc",
            .title = "Root Doc"
        };
        auto root_create_denied = doc_service.create_document(root_doc_req, regular_user);
        assert(!root_create_denied.has_value());
        assert(root_create_denied.error() == cme::ErrorCode::PermissionDenied);

        // Grant EVERYONE EDIT on root directory
        auto perm_res = doc_service.set_node_permission(
            "DIRECTORY", "", "", "EVERYONE", "", "EDIT", true, author_user
        );
        assert(perm_res.has_value());

        // Now regular user CAN create document at root
        auto root_create_allowed = doc_service.create_document(root_doc_req, regular_user);
        assert(root_create_allowed.has_value());

        // Clean up root doc
        auto rm_root_doc = doc_service.delete_document(root_create_allowed.value().id, author_user);
        assert(rm_root_doc.has_value());

        // Revoke EVERYONE permission on root directory
        {
            auto conn_r = pool->acquire();
            assert(conn_r.has_value());
            pqxx::work r_tx(conn_r->get());
            r_tx.exec("DELETE FROM permissions WHERE target_type = 'DIRECTORY' AND COALESCE(directory_path, '') = '' AND grantee_type = 'EVERYONE';");
            r_tx.exec("DELETE FROM documents WHERE fs_path = 'root_test_doc.md' OR fs_path LIKE '%root_test_doc.md';");
            r_tx.commit();
        }

        // Creating directory at root is now denied again
        auto root_mkdir_denied = doc_service.create_directory("root_subfolder", regular_user);
        assert(!root_mkdir_denied.has_value());
        assert(root_mkdir_denied.error() == cme::ErrorCode::PermissionDenied);
        std::cout << "  - Root directory permissions enforcement and EVERYONE ACL verified.\n";
    }

    // -------------------------------------------------------------------------
    // 2. Full HTTP REST Endpoints Integration Tests (Live Curl)
    // -------------------------------------------------------------------------
    std::cout << "\n[TEST 2] Testing HTTP REST API endpoints on live server daemon...\n";
    std::filesystem::path server_storage = std::filesystem::temp_directory_path() / "cme_doc_server_storage";
    std::filesystem::remove_all(server_storage);

    cme::config::AppConfig srv_cfg;
    srv_cfg.server.bind = "127.0.0.1";
    srv_cfg.server.port = 18083;
    srv_cfg.storage.root_path = server_storage.string();
    srv_cfg.database.url = db_url;
    srv_cfg.database.lease_enabled = false;

    auto server = std::make_shared<cme::server::Server>(srv_cfg);
    std::thread server_thread([server]() {
        auto res = server->start();
        (void)res;
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    std::string base_url = "http://127.0.0.1:18083";

    // Obtain API token for doc_author
    std::string token;
    {
        std::string token_body = "{\"username\":\"doc_author\",\"password\":\"pass123\"}";
        auto resp = http_curl("POST", base_url + "/api/v1/auth/tokens", {"Content-Type: application/json"}, token_body);
        assert(resp.status_code == 201);
        auto json = nlohmann::json::parse(resp.body);
        token = json["token"].get<std::string>();
        assert(!token.empty());
    }
    std::vector<std::string> auth_header = {"Authorization: Bearer " + token};

    // 2.1 POST /api/v1/documents (Exact Step 2.3 verification command from spec)
    std::string rest_doc_id;
    {
        std::string create_body = "{\"path\":\"guides/intro.md\",\"content\":\"# Intro\\nHello world\"}";
        auto resp = http_curl("POST", base_url + "/api/v1/documents", {"Authorization: Bearer " + token, "Content-Type: application/json"}, create_body);
        assert(resp.status_code == 201);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.contains("id"));
        assert(json["path"] == "guides/intro.md");
        assert(json["title"] == "Intro");
        rest_doc_id = json["id"].get<std::string>();
        std::cout << "  - POST /api/v1/documents created document ID: " << rest_doc_id << "\n";
    }

    // 2.2 GET /api/v1/documents/{id}/raw (Exact Step 2.3 verification command from spec)
    {
        auto resp = http_curl("GET", base_url + "/api/v1/documents/" + rest_doc_id + "/raw", auth_header);
        assert(resp.status_code == 200);
        assert(resp.body == "# Intro\nHello world");
        assert(resp.headers.find("text/markdown") != std::string::npos);
        std::cout << "  - GET /api/v1/documents/{id}/raw returned exact expected markdown.\n";
    }

    // 2.3 GET /api/v1/documents/by-path
    {
        auto resp = http_curl("GET", base_url + "/api/v1/documents/by-path?path=guides/intro.md", auth_header);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["id"] == rest_doc_id);
        assert(json["path"] == "guides/intro.md");
        std::cout << "  - GET /api/v1/documents/by-path returned document JSON.\n";
    }

    // 2.4 GET /api/v1/documents/{id}
    {
        auto resp = http_curl("GET", base_url + "/api/v1/documents/" + rest_doc_id, auth_header);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["id"] == rest_doc_id);
        assert(json["content"] == "# Intro\nHello world");
        std::cout << "  - GET /api/v1/documents/{id} returned full document payload.\n";
    }

    // 2.5 PUT /api/v1/documents/{id}
    {
        std::string put_body = "{\"content\":\"# Intro\\nCollaborative Live Edit\",\"title\":\"Intro Guide\"}";
        auto resp = http_curl("PUT", base_url + "/api/v1/documents/" + rest_doc_id, {"Authorization: Bearer " + token, "Content-Type: application/json"}, put_body);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["content"] == "# Intro\nCollaborative Live Edit");
        assert(json["title"] == "Intro Guide");

        // Verify raw reflects update
        auto raw_resp = http_curl("GET", base_url + "/api/v1/documents/" + rest_doc_id + "/raw", auth_header);
        assert(raw_resp.body == "# Intro\nCollaborative Live Edit");
        std::cout << "  - PUT /api/v1/documents/{id} updated document content.\n";

        // 2.5b PATCH /api/v1/documents/{id} with number_headers
        std::string patch_body = "{\"number_headers\":true}";
        auto patch_resp = http_curl("PATCH", base_url + "/api/v1/documents/" + rest_doc_id, {"Authorization: Bearer " + token, "Content-Type: application/json"}, patch_body);
        assert(patch_resp.status_code == 200);
        auto patch_json = nlohmann::json::parse(patch_resp.body);
        assert(patch_json["number_headers"] == true);
        std::cout << "  - PATCH /api/v1/documents/{id} updated number_headers metadata.\n";

        // 2.5c GET /api/v1/documents/{id}/revisions
        auto revs_resp = http_curl("GET", base_url + "/api/v1/documents/" + rest_doc_id + "/revisions", auth_header);
        assert(revs_resp.status_code == 200);
        auto revs_json = nlohmann::json::parse(revs_resp.body);
        assert(revs_json.is_array());
        assert(revs_json.size() >= 2);
        assert(revs_json[0]["revision_number"] == 2);
        assert(revs_json[0]["is_latest"] == true);
        assert(revs_json[1]["revision_number"] == 1);
        assert(revs_json[1]["is_latest"] == false);
        std::cout << "  - GET /api/v1/documents/{id}/revisions returned revision summaries.\n";

        // GET specific revision content
        auto rev1_resp = http_curl("GET", base_url + "/api/v1/documents/" + rest_doc_id + "/revisions/1", auth_header);
        assert(rev1_resp.status_code == 200);
        auto rev1_json = nlohmann::json::parse(rev1_resp.body);
        assert(rev1_json["revision_number"] == 1);
        assert(rev1_json["content"] == "# Intro\nHello world");

        auto rev2_resp = http_curl("GET", base_url + "/api/v1/documents/" + rest_doc_id + "/revisions/2", auth_header);
        assert(rev2_resp.status_code == 200);
        auto rev2_json = nlohmann::json::parse(rev2_resp.body);
        assert(rev2_json["revision_number"] == 2);
        assert(rev2_json["content"] == "# Intro\nCollaborative Live Edit");
        std::cout << "  - GET /api/v1/documents/{id}/revisions/{rev} returned revision snapshots.\n";

        // 2.5d GET /api/v1/documents/{id}/revisions for binary files (e.g. PDF/PNG with no history)
        // Must return empty array without failing with invalid byte sequence UTF-8 error
        {
            std::string binary_data = "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\xff\xfe\xfd";
            std::string bin_path = "assets/sample_diagram.png";
            storage->write_file(bin_path, binary_data);

            std::string bin_doc_id;
            {
                pqxx::work wtx(conn_res->get());
                auto r = wtx.exec_params(
                    "INSERT INTO documents (fs_path, title, owner_user_id) VALUES ($1, 'Sample PNG', $2::uuid) "
                    "ON CONFLICT (fs_path) DO UPDATE SET updated_at = NOW() RETURNING id::text;",
                    bin_path, user_id
                );
                bin_doc_id = r[0][0].c_str();
                wtx.commit();
            }

            auto bin_revs_resp = http_curl("GET", base_url + "/api/v1/documents/" + bin_doc_id + "/revisions", auth_header);
            assert(bin_revs_resp.status_code == 200);
            auto bin_revs_json = nlohmann::json::parse(bin_revs_resp.body);
            assert(bin_revs_json.is_array());
            assert(bin_revs_json.empty());
            std::cout << "  - GET /api/v1/documents/{id}/revisions for binary file returns empty list gracefully.\n";
        }

        // 2.5e LLM qualification on Document Create, Update (PUT/PATCH) and Revision attribution
        {
            // 1. Create document with LLM model attribution in JSON body
            nlohmann::json create_llm_payload = {
                {"path", "docs/ai_generated_guide.md"},
                {"title", "AI Generated Guide"},
                {"content", "# AI Guide\nCreated by Gemini."},
                {"llm_model", "gemini-1.5-pro"}
            };
            auto create_llm_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, create_llm_payload.dump());
            assert(create_llm_resp.status_code == 201);
            auto ai_doc_json = nlohmann::json::parse(create_llm_resp.body);
            std::string ai_doc_id = ai_doc_json["id"].get<std::string>();

            // Verify revision 1 has llm_model
            auto ai_revs_resp = http_curl("GET", base_url + "/api/v1/documents/" + ai_doc_id + "/revisions", auth_header);
            assert(ai_revs_resp.status_code == 200);
            auto ai_revs = nlohmann::json::parse(ai_revs_resp.body);
            assert(ai_revs.size() == 1);
            assert(ai_revs[0]["revision_number"] == 1);
            assert(ai_revs[0]["llm_model"] == "gemini-1.5-pro");
            assert(ai_revs[0]["llm"] == "gemini-1.5-pro");

            // 2. Update via PUT with X-LLM-Model header
            std::vector<std::string> claude_headers = auth_header;
            claude_headers.push_back("X-LLM-Model: claude-3-5-sonnet");
            nlohmann::json put_payload = {
                {"content", "# AI Guide\nUpdated by Claude 3.5 Sonnet."}
            };
            auto put_resp = http_curl("PUT", base_url + "/api/v1/documents/" + ai_doc_id, claude_headers, put_payload.dump());
            assert(put_resp.status_code == 200);

            // Verify revision 2 has claude-3-5-sonnet
            auto ai_revs2_resp = http_curl("GET", base_url + "/api/v1/documents/" + ai_doc_id + "/revisions", auth_header);
            assert(ai_revs2_resp.status_code == 200);
            auto ai_revs2 = nlohmann::json::parse(ai_revs2_resp.body);
            assert(ai_revs2.size() == 2);
            assert(ai_revs2[0]["revision_number"] == 2);
            assert(ai_revs2[0]["llm_model"] == "claude-3-5-sonnet");
            assert(ai_revs2[0]["llm"] == "claude-3-5-sonnet");

            // 3. Update via PATCH with "llm" property in body
            nlohmann::json patch_payload = {
                {"content", "# AI Guide\nPatched by GPT-4o."},
                {"llm", "gpt-4o"}
            };
            auto patch_resp = http_curl("PATCH", base_url + "/api/v1/documents/" + ai_doc_id, auth_header, patch_payload.dump());
            assert(patch_resp.status_code == 200);

            // Verify revision 3 has gpt-4o
            auto rev3_resp = http_curl("GET", base_url + "/api/v1/documents/" + ai_doc_id + "/revisions/3", auth_header);
            assert(rev3_resp.status_code == 200);
            auto rev3 = nlohmann::json::parse(rev3_resp.body);
            assert(rev3["revision_number"] == 3);
            assert(rev3["llm_model"] == "gpt-4o");
            assert(rev3["llm"] == "gpt-4o");

            // 4. Update via normal human edit (no LLM model)
            nlohmann::json human_payload = {
                {"content", "# AI Guide\nReviewed and edited by human editor."}
            };
            auto human_resp = http_curl("PUT", base_url + "/api/v1/documents/" + ai_doc_id, auth_header, human_payload.dump());
            assert(human_resp.status_code == 200);

            auto rev4_resp = http_curl("GET", base_url + "/api/v1/documents/" + ai_doc_id + "/revisions/4", auth_header);
            assert(rev4_resp.status_code == 200);
            auto rev4 = nlohmann::json::parse(rev4_resp.body);
            assert(rev4["revision_number"] == 4);
            assert(rev4["llm_model"].is_null());
            assert(rev4["llm"].is_null());

            // 5. Verify audit logs contain details->>'llm_model'
            {
                pqxx::work atx(conn_res->get());
                auto r = atx.exec_params(
                    "SELECT action, result, details->>'llm_model' FROM audit_logs "
                    "WHERE document_id = $1::uuid ORDER BY id ASC;",
                    ai_doc_id
                );
                assert(!r.empty());
                bool found_create_audit = false;
                bool found_claude_audit = false;
                bool found_gpt_audit = false;
                bool found_human_audit = false;
                for (const auto& row : r) {
                    std::string act = row[0].as<std::string>();
                    std::string llm = row[2].is_null() ? "" : row[2].as<std::string>();
                    if (act == "CREATE_DOCUMENT" && llm == "gemini-1.5-pro") found_create_audit = true;
                    if (act == "UPDATE_DOCUMENT" && llm == "claude-3-5-sonnet") found_claude_audit = true;
                    if (act == "UPDATE_DOCUMENT" && llm == "gpt-4o") found_gpt_audit = true;
                    if (act == "UPDATE_DOCUMENT" && llm.empty()) found_human_audit = true;
                }
                assert(found_create_audit);
                assert(found_claude_audit);
                assert(found_gpt_audit);
                assert(found_human_audit);
            }
            std::cout << "  - Verified REST LLM qualification in document revisions and audit logs.\n";
        }
    }

    // 2.6 PATCH /api/v1/documents/{id}/move
    {
        std::string move_body = "{\"new_path\":\"guides/manual.md\"}";
        auto resp = http_curl("PATCH", base_url + "/api/v1/documents/" + rest_doc_id + "/move", {"Authorization: Bearer " + token, "Content-Type: application/json"}, move_body);
        assert(resp.status_code == 200);

        // Verify by-path at new path
        auto check_resp = http_curl("GET", base_url + "/api/v1/documents/by-path?path=guides/manual.md", auth_header);
        assert(check_resp.status_code == 200);
        std::cout << "  - PATCH /api/v1/documents/{id}/move renamed document successfully.\n";
    }

    // 2.7 POST & GET /api/v1/documents/{id}/assets
    {
        std::string asset_body = "PNG_MOCK_IMAGE_DATA_12345";
        auto resp = http_curl("POST", base_url + "/api/v1/documents/" + rest_doc_id + "/assets?filename=diagram.png", {"Authorization: Bearer " + token, "Content-Type: image/png"}, asset_body);
        assert(resp.status_code == 201);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["filename"] == "diagram.png");

        // Fetch asset back
        auto get_asset = http_curl("GET", base_url + "/api/v1/documents/" + rest_doc_id + "/assets/diagram.png", auth_header);
        assert(get_asset.status_code == 200);
        assert(get_asset.body == "PNG_MOCK_IMAGE_DATA_12345");
        assert(get_asset.headers.find("image/png") != std::string::npos);
        std::cout << "  - POST and GET /api/v1/documents/{id}/assets verified.\n";
    }

    // 2.8 GET /api/v1/workspaces/tree
    {
        auto resp = http_curl("GET", base_url + "/api/v1/workspaces/tree", auth_header);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.contains("tree"));
        assert(json["tree"].is_array());
        assert(!json["tree"].empty());
        std::cout << "  - GET /api/v1/workspaces/tree returned workspace hierarchy.\n";
    }

    // 2.9 DELETE /api/v1/documents/{id}
    {
        auto resp = http_curl("DELETE", base_url + "/api/v1/documents/" + rest_doc_id, auth_header);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json["status"] == "deleted");

        // Subsequent GET returns 404
        auto check_404 = http_curl("GET", base_url + "/api/v1/documents/" + rest_doc_id, auth_header);
        assert(check_404.status_code == 404);
        std::cout << "  - DELETE /api/v1/documents/{id} soft-deleted document to trash (404 on subsequent get).\n";
    }

    // 2.10 GET /api/v1/trash
    std::string trash_entry_id;
    {
        auto resp = http_curl("GET", base_url + "/api/v1/trash", auth_header);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.contains("trash"));
        assert(json["trash"].is_array());
        assert(!json["trash"].empty());
        trash_entry_id = json["trash"][0]["id"].get<std::string>();
        assert(!trash_entry_id.empty());
        std::cout << "  - GET /api/v1/trash returned soft-deleted items (" << trash_entry_id << ").\n";
    }

    // 2.11 POST /api/v1/trash/{id}/restore
    std::string restored_doc_id;
    {
        auto resp = http_curl("POST", base_url + "/api/v1/trash/" + trash_entry_id + "/restore", auth_header);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.contains("id"));
        assert(json["path"] == "guides/manual.md");
        restored_doc_id = json["id"].get<std::string>();
        std::cout << "  - POST /api/v1/trash/{id}/restore successfully restored document.\n";

        // Check document can now be fetched again
        auto check_restored = http_curl("GET", base_url + "/api/v1/documents/by-path?path=guides/manual.md", auth_header);
        assert(check_restored.status_code == 200);
    }

    // 2.12 GET /api/v1/users/me/recents
    {
        auto resp = http_curl("GET", base_url + "/api/v1/users/me/recents?limit=10", auth_header);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.contains("recents"));
        assert(json["recents"].is_array());
        assert(!json["recents"].empty());
        std::cout << "  - GET /api/v1/users/me/recents retrieved recent documents.\n";
    }

    // 2.13 GET /api/v1/search?q= and title_only
    {
        // Full text search (default) matches title or content
        auto resp = http_curl("GET", base_url + "/api/v1/search?q=Architecture", auth_header);
        assert(resp.status_code == 200);
        auto json = nlohmann::json::parse(resp.body);
        assert(json.contains("results"));
        assert(json["results"].is_array());
        assert(!json["results"].empty());
        assert(json["results"][0].contains("snippet"));

        // Create a document with title "TitleSearchDoc" and content containing unique "ContentKeywordXYZ"
        nlohmann::json create_body = {
            {"path", "specs/TitleSearchDoc.md"},
            {"content", "This file contains ContentKeywordXYZ for testing search scope."},
            {"title", "TitleSearchDoc"}
        };
        auto c_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, create_body.dump());
        assert(c_resp.status_code == 201);
        auto c_json = nlohmann::json::parse(c_resp.body);
        std::string search_test_doc_id = c_json["id"].get<std::string>();

        // Full-text search finding "ContentKeywordXYZ" in content
        auto full_resp = http_curl("GET", base_url + "/api/v1/search?q=ContentKeywordXYZ", auth_header);
        assert(full_resp.status_code == 200);
        auto full_json = nlohmann::json::parse(full_resp.body);
        assert(!full_json["results"].empty());
        assert(full_json["results"][0]["match_type"] == "content");

        // Title-only search for "ContentKeywordXYZ" should return empty results
        auto title_resp1 = http_curl("GET", base_url + "/api/v1/search?q=ContentKeywordXYZ&title_only=true", auth_header);
        assert(title_resp1.status_code == 200);
        auto title_json1 = nlohmann::json::parse(title_resp1.body);
        assert(title_json1["results"].empty());

        // Title-only search for "TitleSearchDoc" should match
        auto title_resp2 = http_curl("GET", base_url + "/api/v1/search?q=TitleSearchDoc&title_only=true", auth_header);
        assert(title_resp2.status_code == 200);
        auto title_json2 = nlohmann::json::parse(title_resp2.body);
        assert(!title_json2["results"].empty());
        assert(title_json2["results"][0]["match_type"] == "title");
        assert(title_json2["results"][0]["title"] == "TitleSearchDoc");

        // Clean up test document
        http_curl("DELETE", base_url + "/api/v1/documents/" + search_test_doc_id, auth_header);

        // Partial path search: e.g. "foo/bar" matching "foo/bar.md", "myfoo/mybar.md", "myfoobar/foobar.md"
        {
            // Unit-verify helper functions directly
            assert(cme::document::DocumentService::build_path_ilike_pattern("foo/bar") == "%foo%/%bar%");
            assert(cme::document::DocumentService::build_path_ilike_pattern("/foo/bar") == "%foo%/%bar%");
            assert(cme::document::DocumentService::build_path_ilike_pattern("foo//bar") == "%foo%/%bar%");
            assert(cme::document::DocumentService::build_path_ilike_pattern("foo/") == "%foo%/%");
            assert(cme::document::DocumentService::build_path_ilike_pattern("100%_a/b_c") == "%100\\%\\_a%/%b\\_c%");

            assert(cme::document::DocumentService::matches_path_query("foo/bar.md", "foo/bar"));
            assert(cme::document::DocumentService::matches_path_query("myfoo/mybar.md", "foo/bar"));
            assert(cme::document::DocumentService::matches_path_query("myfoobar/foobar.md", "foo/bar"));
            assert(cme::document::DocumentService::matches_path_query("a/myfoo/sub/mybar.md", "foo/bar"));
            assert(cme::document::DocumentService::matches_path_query("FOO/BAR.md", "foo/bar"));
            assert(!cme::document::DocumentService::matches_path_query("foobar.md", "foo/bar"));
            assert(!cme::document::DocumentService::matches_path_query("bar/foo.md", "foo/bar"));
            assert(!cme::document::DocumentService::matches_path_query("foo_bar/baz.md", "foo/bar"));
            assert(cme::document::DocumentService::matches_path_query("foo/bar.md", "foo/"));
            assert(!cme::document::DocumentService::matches_path_query("foo.md", "foo/"));

            std::vector<std::string> created_ids;
            auto create_doc = [&](const std::string& p, const std::string& t) {
                nlohmann::json body = {
                    {"path", p},
                    {"content", "Unrelated body text for path search test."},
                    {"title", t}
                };
                auto r = http_curl("POST", base_url + "/api/v1/documents", auth_header, body.dump());
                assert(r.status_code == 201);
                auto j = nlohmann::json::parse(r.body);
                created_ids.push_back(j["id"].get<std::string>());
            };

            create_doc("pfoo/pbar.md", "Exact Path Target");
            create_doc("mypfoo/mypbar.md", "Partial Path Target 1");
            create_doc("mypfoopbar/pfoopbar.md", "Partial Path Target 2");
            create_doc("pfoo/sub/pbar_nested.md", "Nested Path Target");
            create_doc("pfoopbar_flat.md", "Flat Non-Match");
            create_doc("pbar/pfoo.md", "Reversed Non-Match");

            auto collect_paths = [](const nlohmann::json& res_json) {
                std::vector<std::string> paths;
                for (const auto& item : res_json["results"]) {
                    paths.push_back(item["path"].get<std::string>());
                }
                return paths;
            };
            auto contains_path = [](const std::vector<std::string>& paths, const std::string& p) {
                return std::find(paths.begin(), paths.end(), p) != paths.end();
            };

            // 1. Title & Path search (title_only=true) with partial path query
            auto p_title_resp = http_curl(
                "GET",
                base_url + "/api/v1/search?q=pfoo%2Fpbar&title_only=true",
                auth_header
            );
            assert(p_title_resp.status_code == 200);
            auto p_title_json = nlohmann::json::parse(p_title_resp.body);
            auto title_paths = collect_paths(p_title_json);
            assert(contains_path(title_paths, "pfoo/pbar.md"));
            assert(contains_path(title_paths, "mypfoo/mypbar.md"));
            assert(contains_path(title_paths, "mypfoopbar/pfoopbar.md"));
            assert(contains_path(title_paths, "pfoo/sub/pbar_nested.md"));
            assert(!contains_path(title_paths, "pfoopbar_flat.md"));
            assert(!contains_path(title_paths, "pbar/pfoo.md"));
            // Exact contiguous path substring match should rank ahead of partial matches
            assert(!title_paths.empty() && title_paths[0] == "pfoo/pbar.md");
            assert(p_title_json["results"][0]["match_type"] == "path");

            // 2. Full-text search (title_only=false) with partial path query
            auto p_full_resp = http_curl(
                "GET",
                base_url + "/api/v1/search?q=pfoo%2Fpbar",
                auth_header
            );
            assert(p_full_resp.status_code == 200);
            auto p_full_json = nlohmann::json::parse(p_full_resp.body);
            auto full_paths = collect_paths(p_full_json);
            assert(contains_path(full_paths, "pfoo/pbar.md"));
            assert(contains_path(full_paths, "mypfoo/mypbar.md"));
            assert(contains_path(full_paths, "mypfoopbar/pfoopbar.md"));
            assert(contains_path(full_paths, "pfoo/sub/pbar_nested.md"));
            assert(!contains_path(full_paths, "pfoopbar_flat.md"));
            assert(!contains_path(full_paths, "pbar/pfoo.md"));
            assert(!full_paths.empty() && full_paths[0] == "pfoo/pbar.md");

            // Clean up partial path test documents
            for (const auto& id : created_ids) {
                http_curl("DELETE", base_url + "/api/v1/documents/" + id, auth_header);
            }
            std::cout << "  - Verified partial path search (foo/bar -> foo/bar.md, myfoo/mybar.md, myfoobar/foobar.md) in both modes.\n";
        }

        // Verify skipping binary documents during text search
        {
            std::string bin_content = "%PDF-1.4 binary content with BinaryContentKeyword999 and \x00\x01\x02 bytes";
            auto b_resp = http_curl("POST", base_url + "/api/v1/workspaces/files?path=specs/UniqueBinDoc123.pdf", auth_header, bin_content);
            assert(b_resp.status_code == 200 || b_resp.status_code == 201);
            auto b_json = nlohmann::json::parse(b_resp.body);
            std::string bin_doc_id = b_json["id"].get<std::string>();

            // 1. Text search for content keyword in binary file -> MUST be skipped / empty
            auto text_search_resp1 = http_curl("GET", base_url + "/api/v1/search?q=BinaryContentKeyword999", auth_header);
            assert(text_search_resp1.status_code == 200);
            auto text_search_json1 = nlohmann::json::parse(text_search_resp1.body);
            assert(text_search_json1["results"].empty());

            // 2. Text search for binary file title -> MUST be skipped in text search mode
            auto text_search_resp2 = http_curl("GET", base_url + "/api/v1/search?q=UniqueBinDoc123", auth_header);
            assert(text_search_resp2.status_code == 200);
            auto text_search_json2 = nlohmann::json::parse(text_search_resp2.body);
            assert(text_search_json2["results"].empty());

            // 3. Title-only search for binary file title -> MUST find it
            auto title_search_resp = http_curl("GET", base_url + "/api/v1/search?q=UniqueBinDoc123&title_only=true", auth_header);
            assert(title_search_resp.status_code == 200);
            auto title_search_json = nlohmann::json::parse(title_search_resp.body);
            assert(!title_search_json["results"].empty());
            assert(title_search_json["results"][0]["match_type"] == "title");
            assert(title_search_json["results"][0]["title"] == "UniqueBinDoc123.pdf");

            // Clean up binary test document
            http_curl("DELETE", base_url + "/api/v1/documents/" + bin_doc_id, auth_header);
            std::cout << "  - Verified binary documents are skipped in text search and preserved in title-only search.\n";
        }

        // Issue #34 Test: Verify search snippet with multi-byte UTF-8 cut boundary and raw invalid byte resilience
        {
            // Construct a document where an emoji is positioned around 35 bytes from match
            // 34 ASCII chars + 4-byte rocket emoji + " UTF8MatchWord " + 34 ASCII chars + emoji
            std::string utf8_doc_content = "1234567890123456789012345678901234\xF0\x9F\x9A\x80 UTF8MatchWord 1234567890123456789012345678901234\xF0\x9F\x9A\x80 trailing";
            nlohmann::json utf8_body = {
                {"path", "specs/Utf8BoundaryTest.md"},
                {"content", utf8_doc_content},
                {"title", "Utf8BoundaryTest"}
            };
            auto u_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, utf8_body.dump());
            assert(u_resp.status_code == 201);
            auto u_json = nlohmann::json::parse(u_resp.body);
            std::string utf8_doc_id = u_json["id"].get<std::string>();

            // Search for UTF8MatchWord - cut boundary will land on or right beside the emoji
            auto s_resp = http_curl("GET", base_url + "/api/v1/search?q=UTF8MatchWord", auth_header);
            assert(s_resp.status_code == 200);
            auto s_json = nlohmann::json::parse(s_resp.body);
            assert(!s_json["results"].empty());
            assert(s_json["results"][0].contains("snippet"));
            std::string snip = s_json["results"][0]["snippet"].get<std::string>();
            assert(!snip.empty());

            // Test non-numeric limit parameter - must not throw std::invalid_argument / crash server
            auto bad_limit_resp = http_curl("GET", base_url + "/api/v1/search?q=UTF8MatchWord&limit=not_a_number", auth_header);
            assert(bad_limit_resp.status_code == 200);

            // Clean up
            http_curl("DELETE", base_url + "/api/v1/documents/" + utf8_doc_id, auth_header);
            std::cout << "  - Issue #34: UTF-8 character boundary cutting and invalid limit parameter verified without server crash.\n";
        }

        // Test Non-Admin Search & Per-Search Permission Enforcement
        {
            std::string unpriv_user_id;
            std::string unpriv_token;
            {
                pqxx::work tx(conn_res->get());
                std::string pw_hash = cme::auth::hash_password_bcrypt("pass123", 10);
                auto res = tx.exec_params(
                    "INSERT INTO users (username, password_hash, display_name, is_system_admin) "
                    "VALUES ('unpriv_searcher', $1, 'Unpriv Searcher', FALSE) RETURNING id::text;",
                    pw_hash
                );
                unpriv_user_id = res[0][0].as<std::string>();
                tx.commit();
            }

            auto sess_mgr = std::make_shared<cme::auth::SessionManager>(pool);
            auto sess_res = sess_mgr->create_session(unpriv_user_id, 24, "127.0.0.1", "test-agent");
            assert(sess_res.has_value());
            unpriv_token = sess_res->raw_token;
            std::vector<std::string> unpriv_auth_header = {"Authorization: Bearer " + unpriv_token};

            // 1. Create a secret document owned by admin (no permission for unpriv_searcher)
            nlohmann::json secret_body = {
                {"path", "specs/AdminSecretPermDoc.md"},
                {"content", "TopSecretKeyword98765 only accessible by admins."},
                {"title", "AdminSecretPermDoc"}
            };
            auto s_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, secret_body.dump());
            assert(s_resp.status_code == 201);
            auto s_json = nlohmann::json::parse(s_resp.body);
            std::string secret_doc_id = s_json["id"].get<std::string>();

            // 2. Create a shared document where unpriv_searcher is granted READ permission
            nlohmann::json shared_body = {
                {"path", "specs/SharedPermDoc.md"},
                {"content", "SharedContentKeyword54321 accessible by unprivileged searcher."},
                {"title", "SharedPermDoc"}
            };
            auto sh_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, shared_body.dump());
            assert(sh_resp.status_code == 201);
            auto sh_json = nlohmann::json::parse(sh_resp.body);
            std::string shared_doc_id = sh_json["id"].get<std::string>();

            // Grant READ to unpriv_searcher on shared_doc_id
            {
                pqxx::work g_tx(conn_res->get());
                g_tx.exec_params(
                    "INSERT INTO permissions (target_type, target_id, grantee_type, grantee_id, access_level) "
                    "VALUES ('DOCUMENT', $1::uuid, 'USER', $2::uuid, 'READ');",
                    shared_doc_id, unpriv_user_id
                );
                g_tx.commit();
            }

            // Unprivileged user searching for secret keyword -> MUST be filtered out (empty results)
            auto unpriv_secret_search = http_curl("GET", base_url + "/api/v1/search?q=TopSecretKeyword98765", unpriv_auth_header);
            assert(unpriv_secret_search.status_code == 200);
            auto unpriv_secret_json = nlohmann::json::parse(unpriv_secret_search.body);
            assert(unpriv_secret_json["results"].is_array());
            assert(unpriv_secret_json["results"].empty());

            // Admin searching for secret keyword -> MUST find it
            auto admin_secret_search = http_curl("GET", base_url + "/api/v1/search?q=TopSecretKeyword98765", auth_header);
            assert(admin_secret_search.status_code == 200);
            auto admin_secret_json = nlohmann::json::parse(admin_secret_search.body);
            assert(admin_secret_json["results"].size() == 1);
            assert(admin_secret_json["results"][0]["id"] == secret_doc_id);

            // Unprivileged user searching for shared keyword -> MUST find it
            auto unpriv_shared_search = http_curl("GET", base_url + "/api/v1/search?q=SharedContentKeyword54321", unpriv_auth_header);
            assert(unpriv_shared_search.status_code == 200);
            auto unpriv_shared_json = nlohmann::json::parse(unpriv_shared_search.body);
            assert(unpriv_shared_json["results"].size() == 1);
            assert(unpriv_shared_json["results"][0]["id"] == shared_doc_id);

            // Clean up
            http_curl("DELETE", base_url + "/api/v1/documents/" + secret_doc_id, auth_header);
            http_curl("DELETE", base_url + "/api/v1/documents/" + shared_doc_id, auth_header);
            {
                pqxx::work c_tx(conn_res->get());
                c_tx.exec_params("DELETE FROM users WHERE id = $1::uuid;", unpriv_user_id);
                c_tx.commit();
            }
            std::cout << "  - Verified per-search batched permission check isolating unprivileged search from unauthorized documents.\n";
        }

        // Test Concurrent Async Searches
        {
            std::vector<std::thread> search_threads;
            std::atomic<int> success_count{0};
            for (int i = 0; i < 6; ++i) {
                search_threads.emplace_back([&, i]() {
                    auto res = http_curl("GET", base_url + "/api/v1/search?q=Architecture", auth_header);
                    if (res.status_code == 200 || res.status_code == 429) {
                        success_count.fetch_add(1);
                    }
                });
            }
            for (auto& t : search_threads) {
                if (t.joinable()) t.join();
            }
            assert(success_count == 6);
            std::cout << "  - Verified concurrent asynchronous searches processed without event loop blocking.\n";
        }

        std::cout << "  - GET /api/v1/search returned query matches with snippets and validated title_only filtering.\n";
    }

    // 2.14 DELETE /api/v1/trash/{id} (Purge)
    {
        // First delete it back to trash
        auto del_resp = http_curl("DELETE", base_url + "/api/v1/documents/" + restored_doc_id, auth_header);
        assert(del_resp.status_code == 200);
        auto del_json = nlohmann::json::parse(del_resp.body);
        std::string new_trash_id = del_json["trash_id"].get<std::string>();

        // Now purge
        auto purge_resp = http_curl("DELETE", base_url + "/api/v1/trash/" + new_trash_id, auth_header);
        assert(purge_resp.status_code == 200);
        auto purge_json = nlohmann::json::parse(purge_resp.body);
        assert(purge_json["status"] == "purged");
        std::cout << "  - DELETE /api/v1/trash/{id} permanently purged item.\n";

        // Test 10: POST /api/v1/workspaces/directories creates an empty directory without README.md
        nlohmann::json mkdir_body = {{"path", "empty_folder/sub_folder"}};
        auto mkdir_resp = http_curl("POST", base_url + "/api/v1/workspaces/directories", auth_header, mkdir_body.dump());
        assert(mkdir_resp.status_code == 201);
        auto mkdir_json = nlohmann::json::parse(mkdir_resp.body);
        assert(mkdir_json["path"] == "empty_folder/sub_folder");
        assert(mkdir_json["is_directory"] == true);
        assert(std::filesystem::is_directory(server_storage / "content" / "empty_folder" / "sub_folder"));
        assert(!std::filesystem::exists(server_storage / "content" / "empty_folder" / "sub_folder" / "README.md"));
        std::cout << "  - POST /api/v1/workspaces/directories created empty directory without README.md.\n";

        // 2.15 GET /api/v1/workspaces/directory-details
        auto dash_resp = http_curl("GET", base_url + "/api/v1/workspaces/directory-details?path=empty_folder", auth_header);
        assert(dash_resp.status_code == 200);
        auto dash_json = nlohmann::json::parse(dash_resp.body);
        assert(dash_json.contains("items"));
        assert(dash_json["items"].is_array());
        assert(dash_json["items"].size() == 1);
        assert(dash_json["items"][0]["name"] == "sub_folder");
        assert(dash_json["items"][0]["is_directory"] == true);
        std::cout << "  - GET /api/v1/workspaces/directory-details returned child items.\n";

        // 2.16 GET /api/v1/workspaces/principals
        auto princ_resp = http_curl("GET", base_url + "/api/v1/workspaces/principals", auth_header);
        assert(princ_resp.status_code == 200);
        auto princ_json = nlohmann::json::parse(princ_resp.body);
        assert(princ_json.contains("users"));
        assert(princ_json.contains("teams"));
        assert(princ_json["users"].is_array());
        std::cout << "  - GET /api/v1/workspaces/principals returned assignable principals.\n";

        // 2.17 GET /api/v1/workspaces/permissions
        auto perm_resp = http_curl("GET", base_url + "/api/v1/workspaces/permissions?target_type=DIRECTORY&directory_path=empty_folder", auth_header);
        assert(perm_resp.status_code == 200);
        auto perm_json = nlohmann::json::parse(perm_resp.body);
        assert(perm_json["can_manage"] == true);
        assert(perm_json.contains("owner"));
        assert(perm_json.contains("explicit_grants"));
        assert(perm_json.contains("inherited_grants"));
        std::cout << "  - GET /api/v1/workspaces/permissions returned ACL structure and owner.\n";

        // 2.18 POST and DELETE /api/v1/workspaces/permissions
        std::string reader_user_id;
        for (const auto& u : princ_json["users"]) {
            if (u["username"] == "doc_reader") {
                reader_user_id = u["id"].get<std::string>();
                break;
            }
        }
        if (!reader_user_id.empty()) {
            nlohmann::json add_perm = {
                {"target_type", "DIRECTORY"},
                {"directory_path", "empty_folder"},
                {"grantee_type", "USER"},
                {"grantee_id", reader_user_id},
                {"access_level", "READ"}
            };
            auto add_p_resp = http_curl("POST", base_url + "/api/v1/workspaces/permissions", auth_header, add_perm.dump());
            assert(add_p_resp.status_code == 200);
            auto updated_p_json = nlohmann::json::parse(add_p_resp.body);
            assert(!updated_p_json["explicit_grants"].empty());
            int64_t grant_id = updated_p_json["explicit_grants"][0]["id"].get<int64_t>();

            auto del_p_resp = http_curl("DELETE", base_url + "/api/v1/workspaces/permissions/" + std::to_string(grant_id), auth_header);
            assert(del_p_resp.status_code == 200);
            std::cout << "  - POST & DELETE /api/v1/workspaces/permissions managed user ACL grant successfully.\n";
        }

        // Test granting COMMENT access to a TEAM with is_inheritable = false
        if (!team_id.empty()) {
            nlohmann::json add_tp = {
                {"target_type", "DIRECTORY"},
                {"directory_path", "empty_folder"},
                {"grantee_type", "TEAM"},
                {"grantee_id", team_id},
                {"access_level", "COMMENT"},
                {"is_inheritable", false}
            };
            auto add_tp_resp = http_curl("POST", base_url + "/api/v1/workspaces/permissions", auth_header, add_tp.dump());
            assert(add_tp_resp.status_code == 200);
            auto tp_json = nlohmann::json::parse(add_tp_resp.body);
            bool found_team_comment = false;
            for (const auto& g : tp_json["explicit_grants"]) {
                if (g["grantee_type"] == "TEAM" && g["access_level"] == "COMMENT") {
                    assert(g["is_inheritable"] == false);
                    found_team_comment = true;
                }
            }
            assert(found_team_comment);
            std::cout << "  - POST /api/v1/workspaces/permissions granted COMMENT to TEAM with non-inheriting ACL successfully (no prepared statement error).\n";

            // Test Permission Inspector POST
            nlohmann::json test_post_req = {
                {"target_type", "DIRECTORY"},
                {"directory_path", "empty_folder"},
                {"subject_type", "TEAM"},
                {"subject_id", team_id}
            };
            auto test_post_resp = http_curl("POST", base_url + "/api/v1/workspaces/permissions/test", auth_header, test_post_req.dump());
            assert(test_post_resp.status_code == 200);
            auto test_post_json = nlohmann::json::parse(test_post_resp.body);
            assert(test_post_json["effective_level"] == "COMMENT");
            assert(!test_post_json["matched_rules"].empty());
            std::cout << "  - POST /api/v1/workspaces/permissions/test verified effective permissions for team.\n";

            // Test Permission Inspector GET
            auto test_get_resp = http_curl("GET", base_url + "/api/v1/workspaces/permissions/test?target_type=DIRECTORY&directory_path=empty_folder&subject_type=TEAM&subject_id=" + team_id, auth_header);
            assert(test_get_resp.status_code == 200);
            auto test_get_json = nlohmann::json::parse(test_get_resp.body);
            assert(test_get_json["effective_level"] == "COMMENT");
            std::cout << "  - GET /api/v1/workspaces/permissions/test verified effective permissions via query parameters.\n";
        }

        // 2.19 Document Bundle & Asset Management
        nlohmann::json bundle_create = {
            {"path", "docs/manual.bundle"},
            {"is_bundle", true},
            {"content", "# Manual Bundle\nOverview text."}
        };
        auto bundle_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, bundle_create.dump());
        assert(bundle_resp.status_code == 201);
        auto bundle_json = nlohmann::json::parse(bundle_resp.body);
        std::string bundle_doc_id = bundle_json["id"].get<std::string>();
        assert(bundle_json["is_bundle"] == true);

        // Upload asset into bundle
        std::string asset_data = "FAKE_PNG_BINARY_BYTES";
        std::vector<std::string> upload_headers = auth_header;
        upload_headers.push_back("Content-Type: image/png");
        auto up_asset_resp = http_curl("POST", base_url + "/api/v1/documents/" + bundle_doc_id + "/assets?filename=diagram.png", upload_headers, asset_data);
        assert(up_asset_resp.status_code == 201);

        // List bundle assets
        auto list_asset_resp = http_curl("GET", base_url + "/api/v1/documents/" + bundle_doc_id + "/assets", auth_header);
        assert(list_asset_resp.status_code == 200);
        auto list_asset_json = nlohmann::json::parse(list_asset_resp.body);
        assert(list_asset_json["is_bundle"] == true);
        assert(list_asset_json["assets"].is_array());
        assert(list_asset_json["assets"].size() == 1);
        assert(list_asset_json["assets"][0]["name"] == "diagram.png");
        assert(list_asset_json["assets"][0]["is_image"] == true);

        // Delete bundle asset
        auto del_asset_resp = http_curl("DELETE", base_url + "/api/v1/documents/" + bundle_doc_id + "/assets/diagram.png", auth_header);
        assert(del_asset_resp.status_code == 200);

        // Verify assets list is now empty
        auto list_after_resp = http_curl("GET", base_url + "/api/v1/documents/" + bundle_doc_id + "/assets", auth_header);
        assert(list_after_resp.status_code == 200);
        auto list_after_json = nlohmann::json::parse(list_after_resp.body);
        assert(list_after_json["assets"].empty());
        std::cout << "  - Document bundle asset upload, listing, and deletion verified.\n";
    }

    // 2.20 Directory Rename and Delete Lifecycle + Non-Bundle Recognition
    std::cout << "\n[STEP 2.20] Testing Directory Rename, Delete, and Non-Bundle Recognition...\n";
    {
        // Create nested directory
        nlohmann::json dir_create = {{"path", "ops_dir/sub_dir"}};
        auto dir_resp = http_curl("POST", base_url + "/api/v1/workspaces/directories", auth_header, dir_create.dump());
        assert(dir_resp.status_code == 201);

        // Create document inside nested directory
        nlohmann::json doc_create = {
            {"path", "ops_dir/sub_dir/runbook.md"},
            {"title", "Ops Runbook"},
            {"content", "# Operations Runbook\nDetailed steps."}
        };
        auto doc_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, doc_create.dump());
        assert(doc_resp.status_code == 201);
        std::string runbook_id = nlohmann::json::parse(doc_resp.body)["id"].get<std::string>();

        // Set permission on ops_dir
        nlohmann::json perm_grant = {
            {"target_type", "DIRECTORY"},
            {"directory_path", "ops_dir"},
            {"grantee_type", "USER"},
            {"grantee_id", user_id},
            {"access_level", "READ"},
            {"is_inheritable", true}
        };
        auto p_grant_resp = http_curl("POST", base_url + "/api/v1/workspaces/permissions", auth_header, perm_grant.dump());
        assert(p_grant_resp.status_code == 200);

        // Rename directory ops_dir -> production_ops
        nlohmann::json rename_payload = {
            {"old_path", "ops_dir"},
            {"new_path", "production_ops"}
        };
        auto rename_resp = http_curl("PATCH", base_url + "/api/v1/workspaces/directories", auth_header, rename_payload.dump());
        assert(rename_resp.status_code == 200);
        auto rename_json = nlohmann::json::parse(rename_resp.body);
        assert(rename_json["status"] == "success");
        assert(rename_json["new_path"] == "production_ops");

        // Verify document path was updated
        auto doc_get_resp = http_curl("GET", base_url + "/api/v1/documents/by-path?path=production_ops/sub_dir/runbook.md", auth_header);
        assert(doc_get_resp.status_code == 200);
        auto doc_get_json = nlohmann::json::parse(doc_get_resp.body);
        assert(doc_get_json["id"] == runbook_id);
        assert(doc_get_json["path"] == "production_ops/sub_dir/runbook.md");

        // Verify workspace tree contains new path and does not contain old path
        auto tree_check_resp = http_curl("GET", base_url + "/api/v1/workspaces/tree", auth_header);
        assert(tree_check_resp.status_code == 200);
        auto tree_check_json = nlohmann::json::parse(tree_check_resp.body);
        bool found_new_tree = false;
        bool found_old_tree = false;
        for (const auto& item : tree_check_json["tree"]) {
            if (item["path"] == "production_ops/sub_dir/runbook.md") found_new_tree = true;
            if (item["path"] == "ops_dir/sub_dir/runbook.md" || item["path"] == "ops_dir") found_old_tree = true;
        }
        assert(found_new_tree);
        assert(!found_old_tree);

        // Verify directory permissions moved to new path
        auto perm_check_resp = http_curl("GET", base_url + "/api/v1/workspaces/permissions?target_type=DIRECTORY&directory_path=production_ops", auth_header);
        assert(perm_check_resp.status_code == 200);
        auto perm_check_json = nlohmann::json::parse(perm_check_resp.body);
        assert(!perm_check_json["explicit_grants"].empty());

        // Delete directory production_ops to trash
        auto del_dir_resp = http_curl("DELETE", base_url + "/api/v1/workspaces/directories?path=production_ops", auth_header);
        assert(del_dir_resp.status_code == 200);
        auto del_dir_json = nlohmann::json::parse(del_dir_resp.body);
        assert(del_dir_json["status"] == "success");
        std::string dir_trash_id = del_dir_json["trash_id"].get<std::string>();
        assert(!dir_trash_id.empty());

        // Document should no longer be accessible
        auto doc_after_del = http_curl("GET", base_url + "/api/v1/documents/" + runbook_id, auth_header);
        assert(doc_after_del.status_code == 404);

        // Trash should list the deleted directory
        auto trash_list_resp = http_curl("GET", base_url + "/api/v1/trash", auth_header);
        assert(trash_list_resp.status_code == 200);
        auto trash_list_json = nlohmann::json::parse(trash_list_resp.body);
        bool found_in_trash = false;
        for (const auto& item : trash_list_json["trash"]) {
            if (item["id"] == dir_trash_id) {
                found_in_trash = true;
                assert(item["is_directory"] == true);
                break;
            }
        }
        assert(found_in_trash);

        // Verify directory with index.md is NOT recognized as bundle unless named .bundle
        nlohmann::json standard_dir = {{"path", "standard_folder"}};
        auto std_dir_resp = http_curl("POST", base_url + "/api/v1/workspaces/directories", auth_header, standard_dir.dump());
        assert(std_dir_resp.status_code == 201);

        nlohmann::json idx_doc = {
            {"path", "standard_folder/index.md"},
            {"content", "# Standard Folder Index\nNot a bundle!"}
        };
        auto idx_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, idx_doc.dump());
        assert(idx_resp.status_code == 201);

        // Inspect in tree
        auto tree_resp = http_curl("GET", base_url + "/api/v1/workspaces/tree", auth_header);
        assert(tree_resp.status_code == 200);
        auto tree_json = nlohmann::json::parse(tree_resp.body);
        for (const auto& item : tree_json["tree"]) {
            if (item["path"] == "standard_folder") {
                assert(item["is_directory"] == true);
                assert(item["is_bundle"] == false);
            }
        }
        std::cout << "  - Directory rename, delete to trash, and .bundle naming enforcement verified.\n";
    }

    {
        std::cout << "\n[STEP 2.21] Testing stem resolution, folder notes, and stale directory purging...\n";
        // Create directory structure: Highway/Projects/Nanobump US Equities
        nlohmann::json d1 = {{"path", "Highway"}};
        http_curl("POST", base_url + "/api/v1/workspaces/directories", auth_header, d1.dump());
        nlohmann::json d2 = {{"path", "Highway/Projects"}};
        http_curl("POST", base_url + "/api/v1/workspaces/directories", auth_header, d2.dump());
        nlohmann::json d3 = {{"path", "Highway/Projects/Nanobump US Equities"}};
        http_curl("POST", base_url + "/api/v1/workspaces/directories", auth_header, d3.dump());

        // Create the markdown document inside: Highway/Projects/Nanobump US Equities/Nanobump US Equities.md
        nlohmann::json doc_body = {
            {"path", "Highway/Projects/Nanobump US Equities/Nanobump US Equities.md"},
            {"content", "# Nanobump US Equities\nDocument content."}
        };
        auto create_resp = http_curl("POST", base_url + "/api/v1/documents", auth_header, doc_body.dump());
        assert(create_resp.status_code == 201);
        auto doc_json = nlohmann::json::parse(create_resp.body);
        std::string expected_doc_id = doc_json["id"];

        // Artificially insert a stale pure directory record in documents table to simulate legacy DB state
        {
            pqxx::connection conn(db_url);
            pqxx::work wtx(conn);
            wtx.exec_params(
                "INSERT INTO documents (fs_path, title) VALUES ($1, $2) ON CONFLICT DO NOTHING;",
                "Highway/Projects/Nanobump US Equities",
                "Nanobump US Equities"
            );
            wtx.commit();
        }

        // 1. Query by stem "Nanobump US Equities"
        auto stem_resp = http_curl("GET", base_url + "/api/v1/documents/by-path?path=Nanobump%20US%20Equities", auth_header);
        assert(stem_resp.status_code == 200);
        auto stem_json = nlohmann::json::parse(stem_resp.body);
        assert(stem_json["id"] == expected_doc_id);
        assert(stem_json["path"] == "Highway/Projects/Nanobump US Equities/Nanobump US Equities.md");
        assert(stem_json["is_bundle"] == false);

        // 2. Query by directory path "Highway/Projects/Nanobump US Equities"
        auto dir_path_resp = http_curl("GET", base_url + "/api/v1/documents/by-path?path=Highway/Projects/Nanobump%20US%20Equities", auth_header);
        assert(dir_path_resp.status_code == 200);
        auto dir_path_json = nlohmann::json::parse(dir_path_resp.body);
        assert(dir_path_json["id"] == expected_doc_id);
        assert(dir_path_json["path"] == "Highway/Projects/Nanobump US Equities/Nanobump US Equities.md");

        // 3. Verify stale directory record was purged from documents table
        {
            pqxx::connection conn(db_url);
            pqxx::work rtx(conn);
            auto rows = rtx.exec_params(
                "SELECT id FROM documents WHERE fs_path = $1;",
                "Highway/Projects/Nanobump US Equities"
            );
            assert(rows.empty());
        }

        std::cout << "  - Stem and folder note resolution and directory purge verified.\n";
    }

    {
        std::cout << "\n[TEST 18] Bundle ZIP Download and Workspace Asset Import\n";

        {
            pqxx::connection conn(db_url);
            pqxx::work wtx(conn);
            wtx.exec("DELETE FROM documents WHERE fs_path LIKE 'reports/%' OR fs_path LIKE 'shared_assets/%';");
            wtx.commit();
        }

        // 1. Create a bundle document: reports/quarterly.bundle
        auto create_bundle_resp = http_curl(
            "POST",
            base_url + "/api/v1/documents",
            auth_header,
            nlohmann::json{
                {"path", "reports/quarterly.bundle"},
                {"title", "Quarterly Report"},
                {"content", "# Q3 Financial Report\n\n![Chart](images/chart.png)\n"},
                {"is_bundle", true}
            }.dump()
        );
        assert(create_bundle_resp.status_code == 201);
        auto bundle_json = nlohmann::json::parse(create_bundle_resp.body);
        std::string bundle_doc_id = bundle_json["id"].get<std::string>();

        // 2. Upload asset into bundle: chart.png
        auto upload_asset_resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + bundle_doc_id + "/assets?filename=chart.png",
            auth_header,
            "FAKE_PNG_BINARY_DATA_FOR_CHART"
        );
        assert(upload_asset_resp.status_code == 201);

        // 3. Create a standalone file in workspace: shared_assets/company_logo.svg
        auto upload_logo_resp = http_curl(
            "POST",
            base_url + "/api/v1/workspaces/files?path=shared_assets/company_logo.svg",
            auth_header,
            "<svg><circle r='10'/></svg>"
        );
        assert(upload_logo_resp.status_code == 200 || upload_logo_resp.status_code == 201);

        // 4. Import shared_assets/company_logo.svg into the bundle assets list via /api/v1/documents/:id/assets/import
        auto import_resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + bundle_doc_id + "/assets/import",
            auth_header,
            nlohmann::json{
                {"source_path", "shared_assets/company_logo.svg"},
                {"target_filename", "imported_logo.svg"}
            }.dump()
        );
        assert(import_resp.status_code == 201);
        auto import_json = nlohmann::json::parse(import_resp.body);
        assert(import_json["filename"] == "imported_logo.svg");

        // 5. Verify bundle assets list now contains both chart.png and imported_logo.svg
        auto list_assets_resp = http_curl(
            "GET",
            base_url + "/api/v1/documents/" + bundle_doc_id + "/assets",
            auth_header
        );
        assert(list_assets_resp.status_code == 200);
        auto assets_json = nlohmann::json::parse(list_assets_resp.body);
        bool found_chart = false;
        bool found_logo = false;
        for (const auto& a : assets_json["assets"]) {
            std::string n = a["name"].get<std::string>();
            if (n == "chart.png") found_chart = true;
            if (n == "imported_logo.svg") found_logo = true;
        }
        assert(found_chart);
        assert(found_logo);

        // 6. Download bundle zip via /api/v1/workspaces/bundles/zip?path=reports/quarterly.bundle
        auto zip_resp = http_curl(
            "GET",
            base_url + "/api/v1/workspaces/bundles/zip?path=reports/quarterly.bundle",
            auth_header
        );
        assert(zip_resp.status_code == 200);
        assert(zip_resp.headers.find("Content-Type: application/zip") != std::string::npos);
        assert(zip_resp.headers.find("quarterly.bundle.zip") != std::string::npos);
        // Verify PKZIP magic bytes (PK\x03\x04)
        assert(zip_resp.body.size() > 4);
        assert(zip_resp.body[0] == 'P' && zip_resp.body[1] == 'K' && zip_resp.body[2] == 0x03 && zip_resp.body[3] == 0x04);

        // 7. Download bundle zip via /api/v1/documents/:id/bundle.zip
        auto doc_zip_resp = http_curl(
            "GET",
            base_url + "/api/v1/documents/" + bundle_doc_id + "/bundle.zip",
            auth_header
        );
        assert(doc_zip_resp.status_code == 200);
        assert(doc_zip_resp.headers.find("Content-Type: application/zip") != std::string::npos);

        // 8. Test real zip extraction using unzip command-line utility
        std::string test_zip_path = "/tmp/cme_test_quarterly.zip";
        std::ofstream zip_out(test_zip_path, std::ios::binary);
        zip_out.write(zip_resp.body.data(), zip_resp.body.size());
        zip_out.close();

        int unzip_test_ret = std::system("unzip -t /tmp/cme_test_quarterly.zip > /dev/null 2>&1");
        assert(unzip_test_ret == 0);

        std::filesystem::remove(test_zip_path);

        std::cout << "  - Bundle ZIP download and workspace asset import successfully verified.\n";
    }

    // 9. Document to Bundle and Bundle to Document Conversion
    {
        std::cout << "\n[TEST] Testing document <-> bundle conversion (/api/v1/documents/:id/convert)...\n";
        // Create regular document
        auto create_doc_resp = http_curl(
            "POST",
            base_url + "/api/v1/documents",
            auth_header,
            nlohmann::json{
                {"path", "reports/convert_sample.md"},
                {"title", "Convert Sample"},
                {"content", "# Sample Markdown\nOriginal file text.\n"},
                {"is_bundle", false}
            }.dump()
        );
        assert(create_doc_resp.status_code == 201);
        auto doc_json = nlohmann::json::parse(create_doc_resp.body);
        std::string conv_doc_id = doc_json["id"].get<std::string>();
        assert(doc_json["is_bundle"] == false);
        assert(doc_json["path"] == "reports/convert_sample.md");

        // Convert to Bundle
        auto conv_to_bundle_resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + conv_doc_id + "/convert",
            auth_header
        );
        assert(conv_to_bundle_resp.status_code == 200);
        auto conv_to_bundle_json = nlohmann::json::parse(conv_to_bundle_resp.body);
        assert(conv_to_bundle_json["is_bundle"] == true);
        assert(conv_to_bundle_json["path"] == "reports/convert_sample.bundle");

        // Verify storage on disk
        assert(!std::filesystem::exists(server_storage / "content" / "reports/convert_sample.md"));
        assert(std::filesystem::exists(server_storage / "content" / "reports/convert_sample.bundle/index.md"));

        // Upload an asset into the bundle
        auto upload_asset_resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + conv_doc_id + "/assets?filename=embedded_image.png",
            auth_header,
            "TEST_ASSET_CONTENT"
        );
        assert(upload_asset_resp.status_code == 201);
        assert(std::filesystem::exists(server_storage / "content" / "reports/convert_sample.bundle/images/embedded_image.png"));

        // Convert back to regular Document
        auto conv_to_doc_resp = http_curl(
            "POST",
            base_url + "/api/v1/documents/" + conv_doc_id + "/convert",
            auth_header
        );
        assert(conv_to_doc_resp.status_code == 200);
        auto conv_to_doc_json = nlohmann::json::parse(conv_to_doc_resp.body);
        assert(conv_to_doc_json["is_bundle"] == false);
        assert(conv_to_doc_json["path"] == "reports/convert_sample.md");

        // Verify storage on disk:
        // Document should be back at reports/convert_sample.md
        // embedded_image.png should be moved to sibling images directory reports/images/embedded_image.png
        // Bundle folder reports/convert_sample.bundle should no longer exist
        assert(std::filesystem::exists(server_storage / "content" / "reports/convert_sample.md"));
        assert(std::filesystem::exists(server_storage / "content" / "reports/images/embedded_image.png"));
        assert(!std::filesystem::exists(server_storage / "content" / "reports/convert_sample.bundle"));

        std::cout << "  - Document <-> Bundle bidirectional conversion successfully verified.\n";
    }

    // Stop server
    std::cout << "\n[TEST] Stopping server...\n";
    server->stop();
    server_thread.join();

    // Clean up temporary files
    std::filesystem::remove_all(test_storage);
    std::filesystem::remove_all(server_storage);

    // Clean up test database records
    try {
        pqxx::connection conn(db_url);
        pqxx::work clean_tx(conn);
        clean_tx.exec("DELETE FROM documents WHERE fs_path LIKE 'guides/%' OR fs_path LIKE 'docs/%' OR fs_path LIKE 'ops_dir/%' OR fs_path LIKE 'production_ops/%' OR fs_path LIKE 'standard_folder/%' OR fs_path LIKE 'Highway%' OR fs_path LIKE 'reports/%' OR fs_path LIKE 'shared_assets/%';");
        clean_tx.exec("DELETE FROM directory_metadata WHERE directory_path LIKE 'ops_dir%' OR directory_path LIKE 'production_ops%' OR directory_path LIKE 'standard_folder%' OR directory_path LIKE 'Highway%' OR directory_path LIKE 'reports%' OR directory_path LIKE 'shared_assets%';");
        clean_tx.exec("DELETE FROM permissions WHERE directory_path LIKE 'ops_dir%' OR directory_path LIKE 'production_ops%' OR directory_path LIKE 'standard_folder%' OR directory_path LIKE 'Highway%' OR directory_path LIKE 'reports%' OR directory_path LIKE 'shared_assets%';");
        clean_tx.exec("DELETE FROM users WHERE username IN ('doc_author', 'doc_reader');");
        clean_tx.exec("DELETE FROM teams WHERE name = 'doc_reviewers_team';");
        clean_tx.commit();
    } catch (...) {}

    std::cout << "\n========================================================\n";
    std::cout << "=== ALL DOCUMENT & WORKSPACE TESTS PASSED!           ===\n";
    std::cout << "========================================================\n";
    return 0;
}
