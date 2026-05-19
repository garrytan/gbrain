require "test_helper"
require Rails.root.join("lib/tcp_connection")

class TcpConnectionTest < ActiveSupport::TestCase
  setup do
    @prior_global = TcpConnection.global_default_seconds
    TcpConnection.global_default_seconds = nil
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = nil
  end

  teardown do
    TcpConnection.global_default_seconds = @prior_global
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = nil
  end

  test "active_seconds returns nil when nothing is set" do
    assert_nil TcpConnection.active_seconds
  end

  test "active_seconds returns global_default_seconds when no block is active" do
    TcpConnection.global_default_seconds = 600
    assert_equal 600, TcpConnection.active_seconds
  end

  test "with_timeout sets the thread-local for the duration of the block" do
    captured = nil
    TcpConnection.with_timeout(45) do
      captured = TcpConnection.active_seconds
    end

    assert_equal 45, captured
    assert_nil TcpConnection.active_seconds, "thread-local cleared after block"
  end

  test "with_timeout restores prior thread-local value on normal exit" do
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 30
    TcpConnection.with_timeout(10) do
      assert_equal 10, TcpConnection.active_seconds
    end
    assert_equal 30, TcpConnection.active_seconds
  end

  test "with_timeout restores prior thread-local value on exception" do
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 30
    assert_raises(RuntimeError) do
      TcpConnection.with_timeout(10) { raise "boom" }
    end
    assert_equal 30, TcpConnection.active_seconds
  end

  test "with_timeout nests — child can tighten parent" do
    TcpConnection.with_timeout(60) do
      assert_equal 60, TcpConnection.active_seconds
      TcpConnection.with_timeout(15) do
        assert_equal 15, TcpConnection.active_seconds
      end
      assert_equal 60, TcpConnection.active_seconds
    end
  end

  test "with_timeout nests — child CANNOT relax parent's bound (takes min)" do
    TcpConnection.with_timeout(30) do
      assert_equal 30, TcpConnection.active_seconds
      TcpConnection.with_timeout(600) do
        # Child requested 600s but parent's 30s wins — keeps the contract.
        assert_equal 30, TcpConnection.active_seconds
      end
      assert_equal 30, TcpConnection.active_seconds
    end
  end

  test "with_timeout is thread-local — sibling threads don't see it" do
    saw = nil
    TcpConnection.with_timeout(99) do
      Thread.new { saw = TcpConnection.active_seconds }.join
    end
    assert_nil saw
  end

  test "block-active value tightens over global default" do
    TcpConnection.global_default_seconds = 600
    TcpConnection.with_timeout(5) do
      assert_equal 5, TcpConnection.active_seconds
    end
    assert_equal 600, TcpConnection.active_seconds
  end

  test "maybe_apply! with no active seconds is a no-op" do
    assert_nothing_raised { TcpConnection.maybe_apply!(Object.new) }
  end

  test "maybe_apply! with zero or negative is a no-op" do
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 0
    assert_nothing_raised { TcpConnection.maybe_apply!(Object.new) }
  end

  test "maybe_apply! swallows ENOPROTOOPT (macOS / non-Linux)" do
    socket = Object.new
    socket.define_singleton_method(:setsockopt) { |*_| raise Errno::ENOPROTOOPT }

    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 5
    assert_nothing_raised { TcpConnection.maybe_apply!(socket) }
  end

  test "maybe_apply! swallows EINVAL" do
    socket = Object.new
    socket.define_singleton_method(:setsockopt) { |*_| raise Errno::EINVAL }

    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 5
    assert_nothing_raised { TcpConnection.maybe_apply!(socket) }
  end

  test "maybe_apply! captures unexpected errors to Sentry (EPERM, ENOMEM, etc)" do
    socket = Object.new
    socket.define_singleton_method(:setsockopt) { |*_| raise Errno::EPERM }

    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 5
    Sentry.expects(:capture_message).with(
      regexp_matches(/TcpConnection setsockopt failed/),
      has_entries(level: :warning)
    )

    assert_nothing_raised { TcpConnection.maybe_apply!(socket) }
  end

  test "maybe_apply! does NOT alert on known-unsupported errors" do
    socket = Object.new
    socket.define_singleton_method(:setsockopt) { |*_| raise Errno::ENOPROTOOPT }

    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 5
    Sentry.expects(:capture_message).never

    assert_nothing_raised { TcpConnection.maybe_apply!(socket) }
  end

  test "maybe_apply! calls setsockopt with IPPROTO_TCP, opt 18, ms value" do
    socket = mock("socket")
    socket.expects(:setsockopt).with(Socket::IPPROTO_TCP, 18, 30_000)

    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 30
    TcpConnection.maybe_apply!(socket)
  end

  # ─── Linux-only integration: setsockopt is accepted by the kernel ──────────
  #
  # The end-to-end "kernel actually kills a hung connection" test is skipped:
  # on loopback, the receiving kernel ACKs every byte even when the server's
  # userspace never recv()s, so there's no unacked data for TCP_USER_TIMEOUT
  # to fire on. The behavior is well-exercised in production by HAProxy,
  # PostgreSQL, nginx — we don't need to re-prove the kernel works.
  #
  # What we DO test on Linux: the setsockopt call itself succeeds (no error),
  # which proves our wiring is correct (right level, right opt number, right
  # value type). Combined with the rescue-Errno::ENOPROTOOPT path tested
  # above, this gives us full coverage of the application surface.

  test "linux: setsockopt(SOL_TCP, TCP_USER_TIMEOUT) is accepted by the kernel" do
    skip "TCP_USER_TIMEOUT is Linux-only" unless RUBY_PLATFORM.include?("linux")

    server = TCPServer.new(0)
    port = server.addr[1]
    accept_thread = Thread.new { server.accept }
    client = TCPSocket.new("127.0.0.1", port)

    # If the kernel rejects the option, this raises Errno::ENOPROTOOPT/EINVAL.
    # On Ubuntu (CI runner) and Fly's Linux VMs this should succeed silently.
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = 30
    assert_nothing_raised { TcpConnection.maybe_apply!(client) }

    # Round-trip a small message to confirm the socket still works after
    # setsockopt. Catches "the option was set but broke the socket somehow."
    server_socket = accept_thread.value
    client.write("hello")
    assert_equal "hello", server_socket.read(5)
  ensure
    client&.close
    server_socket&.close
    server&.close
    Thread.current[TcpConnection::THREAD_LOCAL_KEY] = nil
  end

  # ─── Initializer hook integration ──────────────────────────────────────────
  #
  # These exercise the `prepend` hooks installed by config/initializers/
  # tcp_user_timeout.rb. We assert TcpConnection.maybe_apply! fires when a
  # real socket is created via Socket.tcp / TCPSocket.open / TCPSocket.new.

  def with_capture
    captured = []
    original = TcpConnection.method(:maybe_apply!)
    TcpConnection.singleton_class.send(:define_method, :maybe_apply!) do |sock|
      captured << sock
      original.call(sock)
    end
    yield captured
  ensure
    TcpConnection.singleton_class.send(:define_method, :maybe_apply!, original)
  end

  test "Socket.tcp non-block form fires maybe_apply! on the returned socket" do
    server = TCPServer.new(0)
    port = server.addr[1]
    accept_thread = Thread.new { server.accept }

    with_capture do |captured|
      sock = Socket.tcp("127.0.0.1", port)
      assert_equal 1, captured.size
      assert_equal sock, captured.first
      sock.close
    end
    accept_thread.value&.close
  ensure
    server&.close
  end

  test "Socket.tcp block form fires maybe_apply! before yielding to caller" do
    server = TCPServer.new(0)
    port = server.addr[1]
    accept_thread = Thread.new { server.accept }

    with_capture do |captured|
      yielded_to_block = nil
      Socket.tcp("127.0.0.1", port) do |sock|
        yielded_to_block = sock
        # Already applied by the time the caller's block runs
        assert_equal 1, captured.size
        assert_equal sock, captured.first
      end
      assert_equal yielded_to_block, captured.first
    end
    accept_thread.value&.close
  ensure
    server&.close
  end

  test "TCPSocket.open non-block form fires maybe_apply!" do
    server = TCPServer.new(0)
    port = server.addr[1]
    accept_thread = Thread.new { server.accept }

    with_capture do |captured|
      sock = TCPSocket.open("127.0.0.1", port)
      assert_equal 1, captured.size
      assert_equal sock, captured.first
      sock.close
    end
    accept_thread.value&.close
  ensure
    server&.close
  end

  test "TCPSocket.open block form fires maybe_apply! before yielding to caller" do
    server = TCPServer.new(0)
    port = server.addr[1]
    accept_thread = Thread.new { server.accept }

    with_capture do |captured|
      yielded_to_block = nil
      TCPSocket.open("127.0.0.1", port) do |sock|
        yielded_to_block = sock
        assert_equal 1, captured.size, "maybe_apply! must fire before block runs"
        assert_equal sock, captured.first
      end
      assert_equal yielded_to_block, captured.first
    end
    accept_thread.value&.close
  ensure
    server&.close
  end
end
