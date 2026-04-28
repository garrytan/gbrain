# Hook every outbound TCP socket creation so we can call
# TcpConnection.maybe_apply! and set the kernel-enforced TCP_USER_TIMEOUT.
#
# Two paths cover essentially all Ruby HTTP traffic:
#   1. `Socket.tcp(host, port)` — used by Net::HTTP under the hood (Ruby 3.x)
#      and by anything that goes through stdlib socket helpers.
#   2. `TCPSocket.open(host, port)` (alias TCPSocket.new) — used by older
#      code paths and gems that build sockets directly.
#
# We `prepend` a Module on the singleton class of each so the original
# implementation is still called first (yielding a real socket), then we
# call `TcpConnection.maybe_apply!` on the freshly-built socket.
#
# Process-wide safety net: we also set a `global_default_seconds` here,
# so even code paths NOT wrapped in `TcpConnection.with_timeout` get a
# generous upper bound. This catches (a) jobs without max_execution_time,
# (b) ad-hoc rake-task HTTP, (c) anything we forgot to wrap. Picked at
# 10 minutes — long enough that legitimate slow requests aren't affected,
# short enough that a wedge is bounded.
#
# Linux-only enforcement; macOS swallows the setsockopt error silently.
#
# See: https://github.com/Garry-s-List/garryslist/issues/943

require Rails.root.join("lib/tcp_connection")

# Process-wide upper bound. Per-job tighter bounds layer on top of this.
TcpConnection.global_default_seconds = 600 # 10 minutes

module TcpConnectionSocketTcpHook
  def tcp(*args, **kwargs, &block)
    if block_given?
      super(*args, **kwargs) do |socket|
        TcpConnection.maybe_apply!(socket)
        block.call(socket)
      end
    else
      socket = super(*args, **kwargs)
      TcpConnection.maybe_apply!(socket)
      socket
    end
  end
end

module TcpConnectionTcpSocketHook
  # TCPSocket.new and TCPSocket.open are both class methods that produce
  # a socket — different gems use different ones. Both also support a
  # block form that yields the socket and returns the block's value (the
  # socket gets closed after the block). For block form we have to apply
  # before yielding to the caller; for non-block form we apply on return.
  def new(*args, **kwargs, &block)
    if block_given?
      super(*args, **kwargs) do |socket|
        TcpConnection.maybe_apply!(socket)
        block.call(socket)
      end
    else
      socket = super(*args, **kwargs)
      TcpConnection.maybe_apply!(socket)
      socket
    end
  end

  def open(*args, **kwargs, &block)
    if block_given?
      super(*args, **kwargs) do |socket|
        TcpConnection.maybe_apply!(socket)
        block.call(socket)
      end
    else
      socket = super(*args, **kwargs)
      TcpConnection.maybe_apply!(socket)
      socket
    end
  end
end

Socket.singleton_class.prepend(TcpConnectionSocketTcpHook)
TCPSocket.singleton_class.prepend(TcpConnectionTcpSocketHook)
