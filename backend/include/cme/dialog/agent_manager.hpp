/**
 * @file agent_manager.hpp
 * @brief Thread-safe registry and message dispatcher for connected local agents.
 */

#pragma once

#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>
#include <mutex>
#include <functional>
#include <chrono>
#include <optional>
#include <cstdint>
#include <nlohmann/json.hpp>

namespace cme::dialog {

/**
 * @struct AgentConnectionInfo
 * @brief Active connection metadata for a user's local agent.
 */
struct AgentConnectionInfo {
    void* ws{nullptr};
    std::string agent_name{"Default Local Agent"};
    std::chrono::system_clock::time_point connected_at{std::chrono::system_clock::now()};
    std::string default_model;
    nlohmann::json models = nlohmann::json::array();
    std::vector<std::string> capabilities;
};

/**
 * @struct ActivePromptInfo
 * @brief Runtime state for an in-flight prompt request on a dialog thread.
 */
struct ActivePromptInfo {
    std::string user_id;
    int64_t started_at_ms{0};
    int64_t last_activity_ms{0};
    std::string streaming_content;
    std::string active_tool;
    std::string active_tool_status;
};

/**
 * @struct QueuedDialogEvent
 * @brief Unacknowledged agent_action or diff_proposal queued for a dialog thread.
 */
struct QueuedDialogEvent {
    std::string id;
    std::string type;
    std::string dialog_id;
    std::string user_id;
    nlohmann::json event;
    int64_t created_at_ms{0};
};

/**
 * @class AgentManager
 * @brief Coordinates active agent sessions, presence tracking, and outbound request routing.
 */
class AgentManager {
public:
    using PublishAgentFn = std::function<void(const std::string& user_id, const std::string& message)>;
    using PublishDialogFn = std::function<void(const std::string& dialog_id, const std::string& message)>;
    using PublishUserFn = std::function<void(const std::string& user_id, const std::string& message)>;

    AgentManager() = default;

    /**
     * @brief Registers an agent WebSocket connection for a given user.
     */
    void register_agent(const std::string& user_id, void* ws, const std::string& agent_name);

    /**
     * @brief Unregisters an agent WebSocket connection when terminated.
     */
    void unregister_agent(const std::string& user_id, void* ws);

    /**
     * @brief Checks if an agent is currently online and connected for a user.
     */
    [[nodiscard]] bool is_agent_online(const std::string& user_id) const;

    /**
     * @brief Returns the name of the active agent for a user, or empty string.
     */
    [[nodiscard]] std::string get_agent_name(const std::string& user_id) const;

    /**
     * @brief Updates advertised models and capabilities for a user's active local agent.
     */
    void update_agent_capabilities(
        const std::string& user_id,
        const std::string& default_model,
        const nlohmann::json& models,
        const std::vector<std::string>& capabilities
    );

    /**
     * @brief Returns a snapshot of the active agent connection info for a user, if online.
     */
    [[nodiscard]] std::optional<AgentConnectionInfo> get_agent_info(const std::string& user_id) const;

    /**
     * @brief Returns total count of currently connected agents.
     */
    [[nodiscard]] size_t active_agent_count() const;

    /**
     * @brief Sets publisher callback for dispatching messages to an agent's pub/sub topic.
     */
    void set_publish_to_agent_fn(PublishAgentFn fn) {
        publish_agent_fn_ = std::move(fn);
    }

    /**
     * @brief Sets publisher callback for dispatching messages to a dialog's pub/sub topic.
     */
    void set_publish_to_dialog_fn(PublishDialogFn fn) {
        publish_dialog_fn_ = std::move(fn);
    }

    /**
     * @brief Sets publisher callback for dispatching messages to a user's pub/sub topic.
     */
    void set_publish_to_user_fn(PublishUserFn fn) {
        publish_user_fn_ = std::move(fn);
    }

    /**
     * @brief Sends a JSON payload to a user's active local agent.
     * @return True if agent was online and message was queued, false otherwise.
     */
    bool send_to_agent(const std::string& user_id, const std::string& message);

    /**
     * @brief Broadcasts a JSON event payload to all clients listening to a dialog thread.
     */
    void send_to_dialog(const std::string& dialog_id, const std::string& message);

    /**
     * @brief Broadcasts a JSON event payload to all UI dialog connections for a user.
     */
    void send_to_user(const std::string& user_id, const std::string& message);

    /**
     * @brief Marks that a prompt has started for a dialog and user.
     * @return Start timestamp in Unix epoch milliseconds.
     */
    int64_t track_prompt_started(const std::string& user_id, const std::string& dialog_id);

    /**
     * @brief Appends a streamed token delta to the in-flight prompt buffer for a dialog.
     */
    void append_streaming_delta(const std::string& dialog_id, const std::string& delta);

    /**
     * @brief Updates the active tool activity for an in-flight prompt on a dialog.
     */
    void update_tool_activity(const std::string& dialog_id, const std::string& tool, const std::string& status);

    /**
     * @brief Marks that a prompt has completed or terminated for a dialog.
     */
    void track_prompt_completed(const std::string& dialog_id);

    /**
     * @brief Checks if a dialog currently has an active prompt running.
     */
    [[nodiscard]] bool is_prompt_pending(const std::string& dialog_id) const;

    /**
     * @brief Retrieves a snapshot of active prompt metadata for a dialog, if running.
     */
    [[nodiscard]] std::optional<ActivePromptInfo> get_pending_prompt_info(const std::string& dialog_id) const;

    /**
     * @brief Retrieves snapshots of all active prompts for a user, keyed by dialog_id.
     */
    [[nodiscard]] std::unordered_map<std::string, ActivePromptInfo> get_user_pending_prompts(const std::string& user_id) const;

    /**
     * @brief Clears and returns all pending dialog_ids for a user (e.g. upon agent disconnect).
     */
    std::vector<std::string> get_and_clear_pending_dialogs(const std::string& user_id);

    /**
     * @brief Enqueues an agent_action or diff_proposal event for a dialog, assigning a stable id and timestamp.
     * @return Enriched event JSON payload.
     */
    nlohmann::json enqueue_dialog_event(
        const std::string& user_id,
        const std::string& dialog_id,
        nlohmann::json event
    );

    /**
     * @brief Returns all unacknowledged queued events for a dialog in chronological order.
     */
    [[nodiscard]] std::vector<nlohmann::json> get_queued_dialog_events(const std::string& dialog_id) const;

    /**
     * @brief Acknowledges and removes a queued dialog event if owned by user_id.
     */
    bool ack_dialog_event(
        const std::string& user_id,
        const std::string& dialog_id,
        const std::string& event_id
    );

    /**
     * @brief Clears all queued events for a dialog (e.g. on delete or truncate).
     */
    void clear_dialog_events(const std::string& dialog_id);

private:
    mutable std::mutex mutex_;
    std::unordered_map<std::string, AgentConnectionInfo> agents_;
    std::unordered_map<std::string, ActivePromptInfo> active_dialog_prompts_;
    std::unordered_map<std::string, std::unordered_set<std::string>> user_active_dialogs_;
    std::unordered_map<std::string, std::vector<QueuedDialogEvent>> queued_dialog_events_;
    uint64_t event_seq_{0};
    PublishAgentFn publish_agent_fn_;
    PublishDialogFn publish_dialog_fn_;
    PublishUserFn publish_user_fn_;
};

} // namespace cme::dialog
