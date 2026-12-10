#include "cme/server/server.hpp"
#include "cme/collab/document_room.hpp"
#include "cme/version.hpp"
#include <cassert>
#include <iostream>
#include <thread>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <nlohmann/json.hpp>

namespace {

struct HttpResponse {
    int status_code{0};
    nlohmann::json body;
};

HttpResponse query_health(int port, const std::string& tmp_prefix) {
    std::string body_file = tmp_prefix + "_body.json";
    std::string code_file = tmp_prefix + "_code.txt";
    std::string cmd =
        "curl -s -o " + body_file + " -w \"%{http_code}\" http://127.0.0.1:" +
        std::to_string(port) + "/api/v1/health > " + code_file;
    int rc = std::system(cmd.c_str());
    assert(rc == 0);

    std::ifstream code_in(code_file);
    assert(code_in.is_open());
    int status_code = 0;
    code_in >> status_code;

    std::ifstream body_in(body_file);
    assert(body_in.is_open());
    nlohmann::json body = nlohmann::json::parse(body_in);

    std::filesystem::remove(body_file);
    std::filesystem::remove(code_file);
    return {status_code, std::move(body)};
}

} // namespace

int main() {
    std::filesystem::path test_storage = std::filesystem::temp_directory_path() / "cme_health_test_storage";
    std::filesystem::remove_all(test_storage);

    cme::config::AppConfig cfg;
    cfg.server.bind = "127.0.0.1";
    cfg.server.port = 8089;
    cfg.storage.root_path = test_storage.string();
    cfg.database.url = "postgresql://cme:secret@localhost:5432/cme_test";
    cfg.database.lease_name = "cme_health_test_lease";

    std::cout << "[TEST] Starting Server in background thread on http://127.0.0.1:8089...\n";
    auto server = std::make_shared<cme::server::Server>(cfg);
    // Use a short grace period so we can verify both degraded (200) and escalated unhealthy (503) states.
    server->set_persistence_config({
        .idle_delay = std::chrono::milliseconds(5000),
        .max_interval = std::chrono::milliseconds(300000),
        .check_interval = std::chrono::milliseconds(200),
        .enable_snapshots = false,
        .auto_evict_idle_rooms = false,
        .flush_failure_grace_period = std::chrono::milliseconds(1000)
    });

    std::thread server_thread([server]() {
        auto res = server->start();
        (void)res;
    });

    // Allow server thread to bind listener
    std::this_thread::sleep_for(std::chrono::milliseconds(300));

    // 1. Healthy baseline -> 200 OK, status == "healthy"
    std::cout << "[TEST] 1. Querying healthy GET /api/v1/health...\n";
    auto resp = query_health(8089, "/tmp/cme_health_test_1");
    std::cout << "[TEST] Received (" << resp.status_code << "):\n" << resp.body.dump(2) << "\n";

    assert(resp.status_code == 200);
    assert(resp.body["status"] == "healthy");
    assert(resp.body["version"] == CME_VERSION_STRING);
    assert(resp.body["authn_provider"] == "delegated");
    assert(resp.body["database"]["status"] == "connected");
    assert(resp.body["database"]["latency_ms"].is_number());
    assert(resp.body["storage"]["status"] == "writable");
    assert(resp.body["storage"]["free_bytes"].is_number());
    assert(resp.body["persistence"]["dirty_rooms_failed_flush"].empty());
    assert(resp.body["persistence"]["oldest_failed_flush_seconds"] == 0);
    assert(resp.body["persistence"]["flush_failure_grace_seconds"] == 1);
    assert(resp.body["persistence"]["flush_failure_grace_exceeded"] == false);

    // 2. Transient room flush failure within grace window -> 200 OK, status == "degraded"
    std::cout << "[TEST] 2. Simulating failed room flush within grace window...\n";
    auto worker = server->persistence_worker();
    assert(worker != nullptr);
    cme::collab::DocumentRoom failing_room("transient_fail_room_1", "unsaved edits", "");
    failing_room.insert_text(0, "edit ");
    auto fail_res = worker->flush_room(failing_room);
    assert(!fail_res.has_value());

    auto degraded_resp = query_health(8089, "/tmp/cme_health_test_2");
    std::cout << "[TEST] Transient failure (" << degraded_resp.status_code << "): status="
              << degraded_resp.body["status"] << "\n";
    assert(degraded_resp.status_code == 200);
    assert(degraded_resp.body["status"] == "degraded");
    assert(degraded_resp.body["persistence"]["dirty_rooms_failed_flush"].size() == 1);
    assert(degraded_resp.body["persistence"]["dirty_rooms_failed_flush"][0] == "transient_fail_room_1");
    assert(degraded_resp.body["persistence"]["flush_failure_grace_exceeded"] == false);

    // 3. Repeated failure retries must preserve the original first-failure timestamp and escalate to 503 after grace period
    std::cout << "[TEST] 3. Waiting past grace period while retries continue to fail...\n";
    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    auto retry_fail_res = worker->flush_room(failing_room);
    assert(!retry_fail_res.has_value());
    std::this_thread::sleep_for(std::chrono::milliseconds(600));

    auto escalated_resp = query_health(8089, "/tmp/cme_health_test_3");
    std::cout << "[TEST] Prolonged failure (" << escalated_resp.status_code << "): status="
              << escalated_resp.body["status"] << ", age_s="
              << escalated_resp.body["persistence"]["oldest_failed_flush_seconds"] << "\n";
    assert(escalated_resp.status_code == 503);
    assert(escalated_resp.body["status"] == "unhealthy");
    assert(escalated_resp.body["persistence"]["flush_failure_grace_exceeded"] == true);
    assert(escalated_resp.body["persistence"]["oldest_failed_flush_seconds"].get<int64_t>() >= 1);
    assert(escalated_resp.body["persistence"]["dirty_rooms_failed_flush"].size() == 1);

    // 4. Recovery once room flushes successfully -> returns to 200 OK, status == "healthy"
    std::cout << "[TEST] 4. Simulating storage recovery and successful flush...\n";
    failing_room.set_fs_path("recovered_note.md");
    auto recover_res = worker->flush_room(failing_room);
    assert(recover_res.has_value());

    auto recovered_resp = query_health(8089, "/tmp/cme_health_test_4");
    std::cout << "[TEST] After recovery (" << recovered_resp.status_code << "): status="
              << recovered_resp.body["status"] << "\n";
    assert(recovered_resp.status_code == 200);
    assert(recovered_resp.body["status"] == "healthy");
    assert(recovered_resp.body["persistence"]["dirty_rooms_failed_flush"].empty());
    assert(recovered_resp.body["persistence"]["flush_failure_grace_exceeded"] == false);
    assert(recovered_resp.body["persistence"]["oldest_failed_flush_seconds"] == 0);

    // 5. Storage truly unavailable (content directory removed so check_health fails) -> immediate 503
    std::cout << "[TEST] 5. Removing storage content directory to verify immediate 503...\n";
    std::filesystem::remove_all(test_storage / "content");
    auto storage_down_resp = query_health(8089, "/tmp/cme_health_test_5");
    std::cout << "[TEST] Storage unavailable (" << storage_down_resp.status_code << "): status="
              << storage_down_resp.body["status"] << ", storage="
              << storage_down_resp.body["storage"]["status"] << "\n";
    assert(storage_down_resp.status_code == 503);
    assert(storage_down_resp.body["status"] == "unhealthy");
    assert(storage_down_resp.body["storage"]["status"] == "error");

    std::cout << "[TEST] Stopping server...\n";
    server->stop();
    server_thread.join();

    // 6. Unstarted server (DB disconnected & storage unconfigured) -> status == "unhealthy"
    {
        cme::config::AppConfig empty_cfg;
        cme::server::Server unstarted_server(empty_cfg);
        auto unstarted_health = unstarted_server.get_health_status();
        assert(unstarted_health["status"] == "unhealthy");
        assert(unstarted_health["database"]["status"] == "disconnected");
        assert(unstarted_health["storage"]["status"] == "unconfigured");
    }

    // Clean up
    std::filesystem::remove_all(test_storage);

    std::cout << "[PASS] server_health_test succeeded!\n";
    return 0;
}
