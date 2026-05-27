defmodule GBrain.Harnesses.SmokeTest do
  @moduledoc """
  Standard tenant smoke test — verifies the whole stack works end-to-end
  on a single brain. One command, one boolean answer.

  Runs the four-step verification:

    1. `/healthz` returns 200 (gateway alive)
    2. Runtime configs parse as valid JSON (config sane)
    3. Trigger one inference call via a dedicated `smoke-test` session
    4. New `inference_usage` row appears within the poll window with
       `status: "ok"` and a 2xx `upstream_status`

  This module is the **generic dispatcher**. Per-runtime smoke
  implementations live alongside their runtime in
  `GBrain.Harnesses.<Runtime>.SmokeTest`. Each implementation runs the
  four checks for whatever its agent surface looks like — for openclaw
  that's the `openclaw` CLI; for the future Hermes runtime it'll be
  Hermes's equivalents. The dispatcher routes purely off the harness's
  `agent` enum via `GBrain.AgentControl.client_for/1`'s sibling
  convention: same enum, different `SmokeTest` module.

  ## Session reuse + chat-pollution avoidance

  The fired turn uses a dedicated `smoke-test` session id (never the
  canonical `brain-<id>` chat session). openclaw stores it at
  `~/.openclaw/agents/main/sessions/smoke-test.jsonl`; the chat UI
  filters to canonical session ids so it stays invisible to customers.
  Reusing the same session id across runs hits the openclaw / Anthropic
  prompt cache after the first warmup.

  Per the no-chatting-on-production-harnesses rule, only callers who've
  picked an allowlisted brain should run smoke. The Mix task wrapper
  doesn't enforce an allowlist — the operator/caller does.

  ## Return shape

      {:ok, %{
        harness_id: 42,
        agent: :openclaw,
        steps: [
          %{step: :health,        ok: true,  detail: "..."},
          %{step: :config_parse,  ok: true,  detail: "..."},
          %{step: :inference_fire, ok: true, detail: "..."},
          %{step: :inference_row, ok: true,  detail: %{model: "...", upstream_status: 200, cost_cents: 0}}
        ],
        duration_ms: 1234
      }}

      {:error, :health_check_failed | :config_parse_failed | :inference_fire_failed
              | :inference_row_missing | :inference_row_not_ok | :no_machine | term(),
       %{...same shape, partial...}}

  Out of scope (future PRs): persisting smoke results to a
  `harness_smoke_results` table, scheduling, UI surfacing.
  """

  alias GBrain.Harnesses.Harness

  @type step_result :: %{
          step: atom(),
          ok: boolean(),
          detail: any()
        }

  @type result :: %{
          harness_id: integer(),
          agent: atom(),
          steps: [step_result()],
          duration_ms: non_neg_integer()
        }

  @doc """
  Run the four-step smoke against the harness with id `harness_id`.

  Options:

    * `:poll_timeout_ms` — total time to wait for the `inference_usage`
      row after firing the inference call. Default `30_000`.
    * `:poll_interval_ms` — interval between DB polls. Default `200`.
    * `:exec_timeout_ms` — timeout for each container exec. Default `60_000`.
      The exec for the inference fire is the longest — Anthropic can take
      a couple seconds and the exec round-trip adds overhead.

  Returns `{:ok, result}` if every step succeeds; `{:error, reason, result}`
  on the first failure (later steps are skipped — no point firing inference
  if the gateway is down).
  """
  @spec run(integer(), keyword()) :: {:ok, result()} | {:error, atom() | term(), result()}
  def run(harness_id, opts \\ []) when is_integer(harness_id) do
    case GBrain.Harnesses.get(harness_id) do
      nil ->
        {:error, :harness_not_found,
         %{harness_id: harness_id, agent: nil, steps: [], duration_ms: 0}}

      %Harness{} = harness ->
        impl = impl_for(harness)
        impl.run(harness, opts)
    end
  end

  # Dispatch off the harness's runtime. Same convention as
  # `GBrain.AgentControl.client_for/1` — a new agent enum value adds
  # a clause here pointing at its sibling `SmokeTest` module.
  defp impl_for(%Harness{agent: :openclaw}), do: GBrain.Harnesses.OpenClaw.SmokeTest
end
