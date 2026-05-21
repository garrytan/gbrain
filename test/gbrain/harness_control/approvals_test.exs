defmodule GBrain.HarnessControl.ApprovalsTest do
  @moduledoc """
  Pins the first capability built on the harness-control substrate.
  Each test pinpoints one axis of the contract: actor gating,
  request → await round-trip, resolve flow, timeout behavior.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.HarnessControl.{Approvals, RequestAwait}
  alias GBrain.Timeline.{Approval, Event}

  setup do
    user = user_fixture()
    brain = harness_fixture(org_fixture(creator: user))
    {:ok, brain: brain, user: user}
  end

  describe "request/3" do
    test "creates a pending approval and audits", %{brain: brain} do
      assert {:ok, %Event{} = event} =
               Approvals.request(
                 brain,
                 %{action_id: "appr_test_1", prompt: "Do X?"},
                 actor: :plugin
               )

      assert event.event_type == :approval
      assert event.body.state == :pending
      assert event.body.action_id == "appr_test_1"
    end

    test "auto-stamps expires_at when not provided", %{brain: brain} do
      assert {:ok, event} =
               Approvals.request(
                 brain,
                 %{action_id: "appr_test_2", prompt: "Do Y?"},
                 actor: :plugin
               )

      assert %DateTime{} = event.body.expires_at
    end

    test "requires :actor opt", %{brain: brain} do
      assert_raise KeyError, fn ->
        Approvals.request(brain, %{action_id: "x", prompt: "?"}, [])
      end
    end

    test "missing required attrs returns changeset error", %{brain: brain} do
      assert {:error, %Ecto.Changeset{}} =
               Approvals.request(brain, %{prompt: "Do X?"}, actor: :plugin)
    end
  end

  describe "request_and_wait/3" do
    test "blocks until resolution and returns the state", %{brain: brain, user: user} do
      # Spawn a resolver in another process that flips the row after a
      # short delay.
      test_pid = self()

      Task.async(fn ->
        # Wait briefly so the awaiting process has subscribed.
        Process.sleep(20)

        body = wait_for_approval("appr_blk")
        {:ok, _} = Approvals.resolve(body, :approved, actor: {:user, user})
        send(test_pid, :resolver_done)
      end)

      assert {:ok, %{state: :approved}} =
               Approvals.request_and_wait(
                 brain,
                 %{action_id: "appr_blk", prompt: "Block until I say"},
                 actor: :plugin
               )

      assert_receive :resolver_done, 1_000
    end

    test "times out cleanly when nobody resolves", %{brain: brain} do
      assert {:error, :timeout} =
               Approvals.request_and_wait(
                 brain,
                 %{action_id: "appr_timeout", prompt: "Will not resolve"},
                 actor: :plugin,
                 await_timeout_ms: 50
               )
    end
  end

  describe "resolve/3" do
    test "flips state, preloads resolver, and broadcasts on the topic", %{
      brain: brain,
      user: user
    } do
      {:ok, event} =
        Approvals.request(
          brain,
          %{action_id: "appr_resolve", prompt: "Approve me"},
          actor: :plugin
        )

      :ok = RequestAwait.subscribe(:approval, "appr_resolve")

      assert {:ok, updated} = Approvals.resolve(event.body, :approved, actor: {:user, user})
      assert updated.state == :approved
      assert updated.resolved_by_user_id == user.id
      assert %{id: _} = updated.resolved_by_user

      assert_receive {:resolved, "appr_resolve", :approved}, 200
    end

    test "rejects :plugin and :agent (only humans can resolve)", %{brain: brain} do
      {:ok, event} =
        Approvals.request(
          brain,
          %{action_id: "appr_no_self", prompt: "Try to self-approve"},
          actor: :plugin
        )

      assert {:error, :forbidden} = Approvals.resolve(event.body, :approved, actor: :plugin)
      assert {:error, :forbidden} = Approvals.resolve(event.body, :approved, actor: :agent)
    end

    test "guards against :pending and :expired at the function head", %{brain: brain, user: user} do
      {:ok, event} =
        Approvals.request(
          brain,
          %{action_id: "appr_guard", prompt: "Try invalid"},
          actor: :plugin
        )

      assert_raise FunctionClauseError, fn ->
        Approvals.resolve(event.body, :pending, actor: {:user, user})
      end

      assert_raise FunctionClauseError, fn ->
        Approvals.resolve(event.body, :expired, actor: {:user, user})
      end
    end
  end

  # Helper: poll the DB for the row the awaiting process just created.
  defp wait_for_approval(action_id, attempts \\ 50) do
    case GBrain.Repo.get_by(Approval, action_id: action_id) do
      %Approval{} = body ->
        body

      nil when attempts > 0 ->
        Process.sleep(5)
        wait_for_approval(action_id, attempts - 1)

      nil ->
        flunk("approval #{action_id} not created within timeout")
    end
  end
end
