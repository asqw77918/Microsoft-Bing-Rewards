#!/usr/bin/env bash
set -euo pipefail

_SKIP_SLEEP_OVERRIDE="${SKIP_RANDOM_SLEEP:-}"

# Restore container environment (ACCOUNT_*, CONFIG_*, etc.) lost when cron spawns this job
if [ -f /etc/container_env ]; then
    # shellcheck source=/dev/null
    . /etc/container_env
fi

# Re-apply the caller's override so sourcing /etc/container_env can't reset it.
[ -n "$_SKIP_SLEEP_OVERRIDE" ] && SKIP_RANDOM_SLEEP="$_SKIP_SLEEP_OVERRIDE"
unset _SKIP_SLEEP_OVERRIDE

export PLAYWRIGHT_BROWSERS_PATH=0
export TZ="${TZ:-UTC}"

cd /usr/src/microsoft-rewards-script
source scripts/lib/dockerLog.sh
docker_log_flush

LOCKFILE=/tmp/run_daily.lock

is_positive_integer() {
    [[ "$1" =~ ^[1-9][0-9]*$ ]]
}

is_nonnegative_integer() {
    [[ "$1" =~ ^[0-9]+$ ]]
}

is_run_daily_process() {
    local pid="$1"
    [ -r "/proc/$pid/cmdline" ] || return 1
    tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q 'scripts/docker/run_daily\.sh'
}

self_heal_lockfile() {
    # If lockfile exists but is empty → remove it
    if [ -f "$LOCKFILE" ]; then
        local lock_content
        lock_content=$(<"$LOCKFILE" || echo "")

        if [[ -z "$lock_content" ]]; then
            docker_log run_daily.sh info "发现空锁文件 → 正在删除。"
            rm -f "$LOCKFILE"
            return
        fi

        # If lockfile contains non-numeric PID → remove it
        if ! [[ "$lock_content" =~ ^[0-9]+$ ]]; then
            docker_log run_daily.sh warn "发现损坏的锁文件内容（'$lock_content'）→ 正在删除。"
            rm -f "$LOCKFILE"
            return
        fi

        # If lockfile contains PID but process is dead → remove it
        if ! kill -0 "$lock_content" 2>/dev/null; then
            docker_log run_daily.sh warn "锁文件中的 PID $lock_content 已失效 → 正在删除过期锁。"
            rm -f "$LOCKFILE"
            return
        fi

        if ! is_run_daily_process "$lock_content"; then
            docker_log run_daily.sh warn "锁文件中的 PID $lock_content 不是 run_daily.sh → 正在删除过期锁。"
            rm -f "$LOCKFILE"
        fi
    fi
}

acquire_lock() {
    local max_attempts=5
    local attempt=0
    local timeout_hours=${STUCK_PROCESS_TIMEOUT_HOURS:-8}
    local timeout_seconds
    local existing_pid="unknown"

    if ! is_positive_integer "$timeout_hours"; then
        docker_log run_daily.sh error "ERROR: STUCK_PROCESS_TIMEOUT_HOURS 必须为正整数。"
        return 2
    fi
    timeout_seconds=$((timeout_hours * 3600))

    while [ $attempt -lt $max_attempts ]; do
        attempt=$((attempt + 1))
        # Try to create lock with current PID
        if (set -C; echo "$$" > "$LOCKFILE") 2>/dev/null; then
            docker_log run_daily.sh info "成功获取锁（PID: $$）"
            return 0
        fi

        # Lock exists, validate it
        if [ -f "$LOCKFILE" ]; then
            existing_pid=$(<"$LOCKFILE" || echo "")

            docker_log run_daily.sh info "锁文件已存在，PID: '$existing_pid'"

            # If lockfile content is invalid → delete and retry
            if [[ -z "$existing_pid" || ! "$existing_pid" =~ ^[0-9]+$ ]]; then
                docker_log run_daily.sh warn "正在删除无效锁文件 → 重试..."
                rm -f "$LOCKFILE"
                continue
            fi

            # If process is dead → delete and retry
            if ! kill -0 "$existing_pid" 2>/dev/null; then
                docker_log run_daily.sh warn "正在删除过期锁（PID 已失效: $existing_pid）"
                rm -f "$LOCKFILE"
                continue
            fi

            if ! is_run_daily_process "$existing_pid"; then
                docker_log run_daily.sh warn "正在删除由无关 PID $existing_pid 持有的过期锁"
                rm -f "$LOCKFILE"
                continue
            fi

            # Check process runtime → kill if exceeded timeout
            local process_age
            if process_age=$(ps -o etimes= -p "$existing_pid" 2>/dev/null | tr -d ' '); then
                if [ "$process_age" -gt "$timeout_seconds" ]; then
                    docker_log run_daily.sh error "正在终止卡住的进程 $existing_pid（${process_age}s > ${timeout_hours}h）"
                    kill -TERM "$existing_pid" 2>/dev/null || true
                    sleep 5
                    kill -KILL "$existing_pid" 2>/dev/null || true
                    rm -f "$LOCKFILE"
                    continue
                fi
            fi
        fi

        docker_log run_daily.sh info "锁由 PID $existing_pid 持有，第 $attempt/$max_attempts 次尝试"
        sleep 2
    done

    docker_log run_daily.sh warn "经过 $max_attempts 次尝试仍无法获取锁，正在退出。"
    return 1
}

release_lock() {
    if [ -f "$LOCKFILE" ]; then
        local lock_pid
        lock_pid=$(<"$LOCKFILE")
        if [ "$lock_pid" = "$$" ]; then
            rm -f "$LOCKFILE"
            docker_log run_daily.sh info "锁已释放（PID: $$）"
        fi
    fi
}

# Always release the lock on exit, including interrupt/termination paths.
trap release_lock EXIT
child_pid=''
stop_child() {
    if [ -n "$child_pid" ]; then
        kill -TERM -- "-$child_pid" 2>/dev/null || kill -TERM "$child_pid" 2>/dev/null || true
        (sleep 15; kill -KILL -- "-$child_pid" 2>/dev/null || true) &
        terminator=$!
        wait "$child_pid" 2>/dev/null || true
        kill "$terminator" 2>/dev/null || true
    fi
}
trap 'stop_child; exit 130' INT
trap 'stop_child; exit 143' TERM

docker_log run_daily.sh info "当前进程 PID: $$"

# Self-heal any broken or empty locks before proceeding
self_heal_lockfile

if acquire_lock; then
    :
else
    lock_status=$?
    [ "$lock_status" -eq 2 ] && exit 1
    exit 0
fi

# Random sleep between MIN and MAX to spread execution
MINWAIT=${MIN_SLEEP_MINUTES:-5}
MAXWAIT=${MAX_SLEEP_MINUTES:-50}

if ! is_nonnegative_integer "$MINWAIT" || ! is_nonnegative_integer "$MAXWAIT"; then
    docker_log run_daily.sh error "ERROR: MIN_SLEEP_MINUTES 和 MAX_SLEEP_MINUTES 必须为非负整数。"
    exit 1
fi
if [ "$MAXWAIT" -lt "$MINWAIT" ]; then
    docker_log run_daily.sh error "ERROR: MAX_SLEEP_MINUTES 必须大于或等于 MIN_SLEEP_MINUTES。"
    exit 1
fi

MINWAIT_SEC=$((MINWAIT*60))
MAXWAIT_SEC=$((MAXWAIT*60))

if [ "${SKIP_RANDOM_SLEEP:-false}" != "true" ]; then
    if [ "$MAXWAIT_SEC" -eq "$MINWAIT_SEC" ]; then
        SLEEPTIME=$MINWAIT_SEC
    else
        SLEEPTIME=$((MINWAIT_SEC + RANDOM % (MAXWAIT_SEC - MINWAIT_SEC + 1)))
    fi
    docker_log run_daily.sh info "随机等待 $((SLEEPTIME/60)) 分钟（$SLEEPTIME 秒）"
    sleep "$SLEEPTIME" &
    child_pid=$!
    wait "$child_pid"
    child_pid=''
else
    docker_log run_daily.sh info "跳过随机等待"
fi

# Start the actual script
docker_log run_daily.sh info "正在启动脚本..."
run_status=0
if [ "${API_MODE:-false}" = "true" ]; then
    setsid node dist/control-api/trigger.js &
else
    setsid node dist/index.js &
fi
child_pid=$!
if wait "$child_pid"; then
    docker_log run_daily.sh info "脚本执行成功。"
else
    run_status=$?
    docker_log run_daily.sh error "ERROR: 脚本执行失败（退出码 $run_status）。"
fi
child_pid=''

docker_log run_daily.sh info "脚本结束"
# Lock is released automatically via trap
exit "$run_status"
