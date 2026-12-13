#include "cme/dialog/agent_manager.hpp"
#include <iostream>

namespace cme::dialog {

void AgentManager::register_agent(const std::string& user_id, void* ws, const std::string& agent_name) {
    std::lock_guard lock(mutex_);
    agents_[user_id] = AgentConnectionInfo{
        .ws = ws,
        .agent_name = agent_name.empty() ? "Default Local Agent" : agent_name,
        .connected_at = std::chrono::system_clock::now()
    };
    std::cout << "[INFO] [AGENT] Agent '" << agents_[user_id].agent_name 
              << "' connected for user " << user_id << "\n";
}

void AgentManager::unregister_agent(const std::string& user_id, void* ws) {
    std::lock_guard lock(mutex_);
    auto it = agents_.find(user_id);
    if (it != agents_.end()) {
        if (ws == nullptr || it->second.ws == ws) {
            std::cout << "[INFO] [AGENT] Agent disconnected for user " << user_id << "\n";
            agents_.erase(it);
        }
    }
}

bool AgentManager::is_agent_online(const std::string& user_id) const {
    std::lock_guard lock(mutex_);
    return agents_.find(user_id) != agents_.end();
}

std::string AgentManager::get_agent_name(const std::string& user_id) const {
    std::lock_guard lock(mutex_);
    auto it = agents_.find(user_id);
    if (it != agents_.end()) {
        return it->second.agent_name;
    }
    return "";
}

size_t AgentManager::active_agent_count() const {
    std::lock_guard lock(mutex_);
    return agents_.size();
}

bool AgentManager::send_to_agent(const std::string& user_id, const std::string& message) {
    PublishAgentFn fn_copy;
    {
        std::lock_guard lock(mutex_);
        if (agents_.find(user_id) == agents_.end()) {
            return false;
        }
        fn_copy = publish_agent_fn_;
    }

    if (fn_copy) {
        fn_copy(user_id, message);
        return true;
    }
    return false;
}

void AgentManager::send_to_dialog(const std::string& dialog_id, const std::string& message) {
    PublishDialogFn fn_copy;
    {
        std::lock_guard lock(mutex_);
        fn_copy = publish_dialog_fn_;
    }

    if (fn_copy) {
        fn_copy(dialog_id, message);
    }
}

void AgentManager::send_to_user(const std::string& user_id, const std::string& message) {
    PublishUserFn fn_copy;
    {
        std::lock_guard lock(mutex_);
        fn_copy = publish_user_fn_;
    }

    if (fn_copy) {
        fn_copy(user_id, message);
    }
}

namespace {

int64_t now_epoch_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()
    ).count();
}

constexpr size_t kMaxBufferedStreamBytes = 2 * 1024 * 1024;

} // namespace

int64_t AgentManager::track_prompt_started(const std::string& user_id, const std::string& dialog_id) {
    std::lock_guard lock(mutex_);
    int64_t now_ms = now_epoch_ms();
    active_dialog_prompts_[dialog_id] = ActivePromptInfo{
        .user_id = user_id,
        .started_at_ms = now_ms,
        .last_activity_ms = now_ms,
        .streaming_content = {},
        .active_tool = {},
        .active_tool_status = {}
    };
    user_active_dialogs_[user_id].insert(dialog_id);
    return now_ms;
}

void AgentManager::append_streaming_delta(const std::string& dialog_id, const std::string& delta) {
    if (dialog_id.empty()) return;
    std::lock_guard lock(mutex_);
    auto it = active_dialog_prompts_.find(dialog_id);
    if (it != active_dialog_prompts_.end()) {
        it->second.last_activity_ms = now_epoch_ms();
        if (!delta.empty() && it->second.streaming_content.size() < kMaxBufferedStreamBytes) {
            size_t remaining = kMaxBufferedStreamBytes - it->second.streaming_content.size();
            it->second.streaming_content.append(delta.data(), std::min(delta.size(), remaining));
        }
    }
}

void AgentManager::update_tool_activity(const std::string& dialog_id, const std::string& tool, const std::string& status) {
    if (dialog_id.empty()) return;
    std::lock_guard lock(mutex_);
    auto it = active_dialog_prompts_.find(dialog_id);
    if (it != active_dialog_prompts_.end()) {
        it->second.last_activity_ms = now_epoch_ms();
        it->second.active_tool = tool;
        it->second.active_tool_status = status;
    }
}

void AgentManager::track_prompt_completed(const std::string& dialog_id) {
    std::lock_guard lock(mutex_);
    auto it = active_dialog_prompts_.find(dialog_id);
    if (it != active_dialog_prompts_.end()) {
        const std::string user_id = it->second.user_id;
        auto uit = user_active_dialogs_.find(user_id);
        if (uit != user_active_dialogs_.end()) {
            uit->second.erase(dialog_id);
            if (uit->second.empty()) {
                user_active_dialogs_.erase(uit);
            }
        }
        active_dialog_prompts_.erase(it);
    }
}

bool AgentManager::is_prompt_pending(const std::string& dialog_id) const {
    std::lock_guard lock(mutex_);
    return active_dialog_prompts_.find(dialog_id) != active_dialog_prompts_.end();
}

std::optional<ActivePromptInfo> AgentManager::get_pending_prompt_info(const std::string& dialog_id) const {
    std::lock_guard lock(mutex_);
    auto it = active_dialog_prompts_.find(dialog_id);
    if (it != active_dialog_prompts_.end()) {
        return it->second;
    }
    return std::nullopt;
}

std::unordered_map<std::string, ActivePromptInfo> AgentManager::get_user_pending_prompts(const std::string& user_id) const {
    std::lock_guard lock(mutex_);
    std::unordered_map<std::string, ActivePromptInfo> result;
    auto uit = user_active_dialogs_.find(user_id);
    if (uit != user_active_dialogs_.end()) {
        for (const auto& dlg_id : uit->second) {
            auto pit = active_dialog_prompts_.find(dlg_id);
            if (pit != active_dialog_prompts_.end()) {
                result.emplace(dlg_id, pit->second);
            }
        }
    }
    return result;
}

std::vector<std::string> AgentManager::get_and_clear_pending_dialogs(const std::string& user_id) {
    std::lock_guard lock(mutex_);
    std::vector<std::string> result;
    auto uit = user_active_dialogs_.find(user_id);
    if (uit != user_active_dialogs_.end()) {
        for (const auto& dlg_id : uit->second) {
            result.push_back(dlg_id);
            active_dialog_prompts_.erase(dlg_id);
        }
        user_active_dialogs_.erase(uit);
    }
    return result;
}

} // namespace cme::dialog
