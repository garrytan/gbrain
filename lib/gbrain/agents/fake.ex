defmodule GBrain.Agents.Fake do
  @moduledoc """
  Test adapter for `GBrain.Agent`. Lets tests script the events the
  agent runtime would emit, then assert against them on the brain
  topic.

  ## Usage

      Phoenix.PubSub.subscribe(GBrain.PubSub, Agent.brain_topic(brain))

      GBrain.Agents.Fake.set_script([
        {:turn_token, %{chunk: "Hi "}},
        {:turn_token, %{chunk: "there"}},
        {:turn_done, %{final_text: "Hi there"}}
      ])

      {:ok, ref} = GBrain.Agent.start_turn(brain, context)

      assert_receive {:turn_token, ^ref, %{chunk: "Hi "}}
      assert_receive {:turn_token, ^ref, %{chunk: "there"}}
      assert_receive {:turn_done, ^ref, %{final_text: "Hi there"}}

  Scripts live in the calling process's process dictionary so each
  async test gets its own. `clear_script/0` resets between cases.

  ## Resolution scripting

  Pending approvals are flipped by calling `Agent.resolve_action/3`,
  which here broadcasts a `{:action_resolved, action_id, choice}`
  event on the brain topic. Tests subscribe and assert. There's no
  side-effect on `timeline_approvals` from the Fake itself — that's
  the caller's job (typically `GBrain.Timeline` mutators, landing in
  later commits).
  """

  @behaviour GBrain.Agent

  alias GBrain.Agent

  # Process-dict key. Scripts are per-process so async tests don't
  # cross-contaminate.
  @script_key {__MODULE__, :script}

  @impl true
  def start_turn(brain, _context) do
    ref = generate_ref()
    script = fetch_script()

    Enum.each(script, fn event ->
      Agent.broadcast(brain, tag_with_ref(event, ref))
    end)

    {:ok, ref}
  end

  @impl true
  def cancel_turn(_brain, _ref), do: :ok

  @impl true
  def resolve_action(brain, action_id, choice) do
    Agent.broadcast(brain, {:action_resolved, action_id, choice})
    :ok
  end

  @impl true
  def health(_brain), do: :healthy

  # ── Test API ───────────────────────────────────────────────────

  @doc """
  Register a script of events for the next `start_turn/2` call from
  this process. Each event is `{type, payload}`; `start_turn` will
  emit it as `{type, turn_ref, payload}` on the brain topic.
  """
  @spec set_script([{atom(), map() | term()}]) :: :ok
  def set_script(script) when is_list(script) do
    Process.put(@script_key, script)
    :ok
  end

  @doc "Clear any registered script. Call between tests."
  @spec clear_script() :: :ok
  def clear_script do
    Process.delete(@script_key)
    :ok
  end

  # ── Internals ──────────────────────────────────────────────────

  defp fetch_script, do: Process.get(@script_key, [])

  defp generate_ref, do: "fake-#{:erlang.unique_integer([:positive, :monotonic])}"

  defp tag_with_ref({type, payload}, ref), do: {type, ref, payload}
end
