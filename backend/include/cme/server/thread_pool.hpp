/**
 * @file thread_pool.hpp
 * @brief Lightweight reusable fixed-size thread pool for offloading asynchronous tasks.
 */

#pragma once

#include <vector>
#include <queue>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <functional>
#include <atomic>
#include <iostream>

namespace cme::server {

class ThreadPool {
public:
    explicit ThreadPool(size_t threads) {
        if (threads == 0) {
            threads = 1;
        }
        workers_.reserve(threads);
        for (size_t i = 0; i < threads; ++i) {
            workers_.emplace_back([this]() {
                while (true) {
                    std::function<void()> task;
                    {
                        std::unique_lock<std::mutex> lock(mutex_);
                        cv_.wait(lock, [this]() { return stop_ || !tasks_.empty(); });
                        if (stop_ && tasks_.empty()) {
                            return;
                        }
                        task = std::move(tasks_.front());
                        tasks_.pop();
                    }
                    if (task) {
                        try {
                            task();
                        } catch (const std::exception& e) {
                            std::cerr << "[ERROR] ThreadPool task exception: " << e.what() << "\n";
                        } catch (...) {
                            std::cerr << "[ERROR] ThreadPool task unknown exception\n";
                        }
                    }
                }
            });
        }
    }

    ~ThreadPool() {
        stop();
    }

    void stop() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (stop_) return;
            stop_ = true;
        }
        cv_.notify_all();
        for (auto& w : workers_) {
            if (w.joinable()) {
                w.join();
            }
        }
        workers_.clear();
    }

    bool post(std::function<void()> task) {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (stop_) return false;
            tasks_.push(std::move(task));
        }
        cv_.notify_one();
        return true;
    }

private:
    std::vector<std::thread> workers_;
    std::queue<std::function<void()>> tasks_;
    std::mutex mutex_;
    std::condition_variable cv_;
    bool stop_{false};
};

} // namespace cme::server
