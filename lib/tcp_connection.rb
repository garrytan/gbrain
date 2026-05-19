# Per-socket TCP_USER_TIMEOUT enforcement.
#
# TCP_USER_TIMEOUT is a Linux kernel socket option (setsockopt level
# SOL_TCP, opt 18) that bounds the total time TCP will hold a connection
# whose data is unacknowledged before forcibly closing it and surfacing
# Errno::ETIMEDOUT to the application. Unlike Net::HTTP#read_timeout
# (userspace, only fires when the read syscall returns) and unlike
# SO_RCVTIMEO (per-recv, defeated by drip-feeding servers), TCP_USER_TIMEOUT
# operates inside the kernel — exactly where a wedged ppoll/recv parks.
#
# This module exposes:
#   - `with_timeout(seconds) { ... }` — sets a thread-local default that
#     `maybe_apply!` consults whenever a new TCP socket is created inside
#     the block. Restores the prior value on exit.
#   - `maybe_apply!(socket)` — called by the Socket/TCPSocket monkey-patches
#     in config/initializers/tcp_user_timeout.rb whenever a fresh outbound
#     TCP socket is built.
#   - `global_default_seconds` — process-wide fallback used when no
#     `with_timeout` block is active. Set in the initializer.
#
# Linux-only. macOS does not support TCP_USER_TIMEOUT — setsockopt raises
# Errno::ENOPROTOOPT (or sometimes Errno::EINVAL), which we silently swallow
# so dev work on Macs is unaffected.
#
# See: https://man7.org/linux/man-pages/man7/tcp.7.html ("TCP_USER_TIMEOUT")
# See: https://github.com/Garry-s-List/garryslist/issues/943

require "socket"

module TcpConnection
  TCP_USER_TIMEOUT = 18 # Socket::SOL_TCP, opt number 18 — Linux 2.6.37+

  THREAD_LOCAL_KEY = :__tcp_user_timeout_seconds__

  class << self
    attr_accessor :global_default_seconds

    # Scope a tighter TCP_USER_TIMEOUT for the duration of the block. New TCP
    # sockets created inside the block (and in any code the block calls)
    # inherit the active value instead of the global default. On exit the
    # prior value is restored.
    #
    # Nesting takes the **minimum** of the active and incoming value, so a
    # child can never relax a parent's bound. A parent at 60s calling a
    # synchronous child at 600s sticks with 60s for the duration — the
    # parent's contract is the upper bound on everything underneath it.
    #
    # Thread-local. Each worker thread has its own setting.
    #
    # NOTE: pooled connections (Net::HTTP::Persistent, libpq pools) retain
    # the bound from whichever code path opened them, not the active block.
    # Per-block tightening is best-effort for pooled clients; the global
    # default is the operative bound for those.
    def with_timeout(seconds)
      seconds = seconds.to_i
      previous = Thread.current[THREAD_LOCAL_KEY]
      effective = previous ? [previous, seconds].min : seconds
      Thread.current[THREAD_LOCAL_KEY] = effective
      yield
    ensure
      Thread.current[THREAD_LOCAL_KEY] = previous
    end

    # Returns the active timeout in seconds for the current thread, or
    # `global_default_seconds` if no block is active. Returns nil if
    # neither is set (no-op for `maybe_apply!`).
    def active_seconds
      Thread.current[THREAD_LOCAL_KEY] || global_default_seconds
    end

    # Sets TCP_USER_TIMEOUT on `socket` to the active seconds value.
    # No-op when no value is configured.
    #
    # Two failure modes:
    #   - Known unsupported (macOS, non-Linux platforms): ENOPROTOOPT /
    #     EINVAL. Silent no-op — expected and intentional.
    #   - Unexpected (EPERM, ENOMEM, EBADF, mocked sockets, etc.): logs
    #     AND fires a Sentry warning. Without the alert, a real Linux
    #     failure would silently disable our enforcement contract — bad
    #     in incidents.
    def maybe_apply!(socket)
      seconds = active_seconds
      return unless seconds && seconds > 0

      ms = seconds * 1_000
      # Use IPPROTO_TCP rather than SOL_TCP. They're the same value (6) on
      # Linux for TCP-level setsockopt, but Ruby on macOS doesn't define
      # Socket::SOL_TCP at all — referencing it raises NameError and bypasses
      # the ENOPROTOOPT/EINVAL rescue path, sending false-positive Sentry
      # alerts on dev Macs.
      socket.setsockopt(Socket::IPPROTO_TCP, TCP_USER_TIMEOUT, ms)
    rescue Errno::ENOPROTOOPT, Errno::EINVAL
      # macOS / non-Linux — TCP_USER_TIMEOUT not supported. Silent no-op.
    rescue => e
      # Real failure on a platform that should support it. Don't crash
      # the request, but DO surface it — a silent failure here defeats
      # the entire enforcement contract.
      Rails.logger.warn "[TcpConnection] setsockopt failed: #{e.class}: #{e.message}" if defined?(Rails)
      Sentry.capture_message(
        "TcpConnection setsockopt failed — TCP_USER_TIMEOUT enforcement disabled for this socket",
        level: :warning,
        extra: { error_class: e.class.name, error_message: e.message, seconds: seconds }
      ) if defined?(Sentry)
    end
  end
end
