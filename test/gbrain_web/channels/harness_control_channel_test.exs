defmodule GBrainWeb.Channels.HarnessControlChannelTest do
  @moduledoc """
  End-to-end tests for the first transport over the harness-control
  surface. Verifies:

    - socket auth via the harness proxy token (happy + rejection)
    - topic ↔ harness binding (can't join another harness's topic)
    - `approvals.request` happy path
    - `approvals.request_and_wait` blocks until a resolver flips state
    - error mapping (forbidden, validation, timeout) → wire envelopes
  """

  use GBrainWeb.ChannelCase, async: false

  import GBrain.TestHelpers

  alias GBrain.HarnessControl.Approvals
  alias GBrain.Harnesses.Harness
  alias GBrain.Repo
  alias GBrainWeb.Channels.HarnessControlSocket

  setup do
    user = user_fixture()
    harness = harness_fixture(org_fixture(creator: user))
    {plain_token, harness_with_token} = give_proxy_token!(harness)
    {:ok, user: user, harness: harness_with_token, token: plain_token}
  end

  describe "connect/3" do
    test "valid token assigns the harness", %{token: token, harness: harness} do
      assert {:ok, socket} =
               connect(HarnessControlSocket, %{"token" => token})

      assert socket.assigns.harness.id == harness.id
    end

    test "missing token rejects", %{} do
      assert :error = connect(HarnessControlSocket, %{})
    end

    test "wrong token rejects", %{} do
      assert :error = connect(HarnessControlSocket, %{"token" => "not-a-real-token"})
    end
  end

  describe "join/3" do
    test "joining own harness topic succeeds", %{token: token, harness: harness} do
      {:ok, socket} = connect(HarnessControlSocket, %{"token" => token})

      assert {:ok, _reply, _socket} =
               subscribe_and_join(
                 socket,
                 GBrainWeb.Channels.HarnessControlChannel,
                 "harness_control:#{harness.id}",
                 %{}
               )
    end

    test "joining a different harness's topic is forbidden", %{token: token} do
      {:ok, socket} = connect(HarnessControlSocket, %{"token" => token})

      assert {:error, %{reason: "forbidden"}} =
               subscribe_and_join(
                 socket,
                 GBrainWeb.Channels.HarnessControlChannel,
                 "harness_control:999999",
                 %{}
               )
    end
  end

  describe "approvals.request" do
    setup %{token: token, harness: harness} do
      {:ok, socket} = connect(HarnessControlSocket, %{"token" => token})

      {:ok, _, socket} =
        subscribe_and_join(
          socket,
          GBrainWeb.Channels.HarnessControlChannel,
          "harness_control:#{harness.id}",
          %{}
        )

      {:ok, socket: socket}
    end

    test "happy path returns an action_id and pending state", %{socket: socket} do
      ref = push(socket, "approvals.request", %{"prompt" => "Run thing?"})
      assert_reply ref, :ok, %{action_id: action_id, state: :pending}
      assert is_binary(action_id)
    end

    test "missing prompt returns validation_error", %{socket: socket} do
      ref = push(socket, "approvals.request", %{})
      assert_reply ref, :error, %{code: "validation_error"}
    end
  end

  describe "approvals.request_and_wait" do
    setup %{token: token, harness: harness} do
      {:ok, socket} = connect(HarnessControlSocket, %{"token" => token})

      {:ok, _, socket} =
        subscribe_and_join(
          socket,
          GBrainWeb.Channels.HarnessControlChannel,
          "harness_control:#{harness.id}",
          %{}
        )

      {:ok, socket: socket}
    end

    test "blocks until a resolver flips state, then replies with the result", %{
      socket: socket,
      harness: harness,
      user: user
    } do
      # Kick off the blocking request. Pin a known action_id so the
      # resolver can find it.
      ref =
        push(socket, "approvals.request_and_wait", %{
          "action_id" => "appr_chan_block",
          "prompt" => "Run me",
          "timeout_ms" => 2_000
        })

      # In another process, flip the row to :approved after a short
      # delay. The channel push should reply with the resolution.
      Task.async(fn ->
        Process.sleep(50)
        body = wait_for_approval(harness, "appr_chan_block")
        {:ok, _} = Approvals.resolve(body, :approved, actor: {:user, user})
      end)

      assert_reply ref, :ok, %{action_id: "appr_chan_block", state: :approved}, 3_000
    end

    test "returns :timeout error when no resolution arrives in time", %{socket: socket} do
      ref =
        push(socket, "approvals.request_and_wait", %{
          "action_id" => "appr_chan_timeout",
          "prompt" => "Will not resolve",
          "timeout_ms" => 50
        })

      assert_reply ref, :error, %{code: "timeout"}, 1_000
    end
  end

  # ── Test helpers ────────────────────────────────────────────────

  defp give_proxy_token!(%Harness{} = harness) do
    plain = "gbi_test_" <> (:crypto.strong_rand_bytes(16) |> Base.url_encode64(padding: false))
    hash = :crypto.hash(:sha256, plain)
    {:ok, h2} = Repo.update(Ecto.Changeset.change(harness, proxy_token_hash: hash))
    {plain, h2}
  end

  defp wait_for_approval(harness, action_id, attempts \\ 50) do
    case Repo.get_by(GBrain.Timeline.Approval, action_id: action_id) do
      %_{} = body ->
        body

      nil when attempts > 0 ->
        Process.sleep(10)
        wait_for_approval(harness, action_id, attempts - 1)

      nil ->
        flunk("approval #{action_id} not created within timeout")
    end
  end
end
