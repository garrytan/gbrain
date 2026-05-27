defmodule GBrain.Harnesses.OpenClaw.SmokeTest do
  @moduledoc """
  Openclaw-specific implementation of the standard tenant smoke test.

  See `GBrain.Harnesses.SmokeTest` for the contract + return shape.
  This module knows about the openclaw CLI, its config-on-disk layout,
  and its session model. A future Hermes runtime ships its own
  `GBrain.Harnesses.Hermes.SmokeTest` with the same four steps spelled
  in its own dialect; nothing in the dispatcher or in the operator
  surface (`mix gbrain.harness.smoke`) changes.

  ## The four checks

    1. **health** — `curl -sf http://127.0.0.1:18789/healthz` inside the
       container, expect a 2xx and a body containing `"ok"`. Same target
       Docker/Fly health probes hit; failures here mean the gateway never
       started or crashed.
    2. **config_parse** — exec `cat | python3 -c 'import json,sys;json.load(sys.stdin)'`
       against the openclaw config files we know exist
       (`~/.openclaw/openclaw.json` and the agent's `auth-profiles.json`).
       Catches the "config write produced invalid JSON" failure shape
       that's bitten us during entrypoint changes.
    3. **inference_fire** — `openclaw agent --session-id smoke-test
       --thinking off -m "ack"`. Uses a dedicated `smoke-test` session
       so it doesn't appear in any customer chat (the LiveView filters
       to canonical `brain-<id>` ids). The session file gets reused
       across runs so the openclaw prompt cache + Anthropic cache_read
       kick in after the first smoke.
    4. **inference_row** — poll `inference_usage` for a row with
       `harness_id = N`, `inserted_at >= started_at`, `status = "ok"`,
       and a 2xx `upstream_status`. Proves the call traversed the
       openclaw → mothership-proxy → Anthropic path and persisted.

  Steps short-circuit: a failure at step N skips steps N+1..4. The
  per-step `detail` is captured for the caller to print.
  """

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.Inference.Usage
  alias GBrain.Repo

  import Ecto.Query

  @gateway_port 18_789
  @smoke_session_id "smoke-test"
  @smoke_message "ack"

  # Config files we expect on every healthy openclaw brain. Paths
  # mirror `docker/runtimes/openclaw/entrypoint.sh` (which sets HOME=/data
  # before any openclaw command, so `~/.openclaw` lands under `/data/.openclaw`).
  @config_files [
    "/data/.openclaw/openclaw.json",
    "/data/.openclaw/agents/main/agent/auth-profiles.json"
  ]

  @default_poll_timeout_ms 30_000
  @default_poll_interval_ms 200
  @default_exec_timeout_ms 60_000

  @doc false
  def run(%Harness{} = harness, opts) do
    started_mono = System.monotonic_time(:millisecond)
    # `started_at` is the cut for the inference-row poll. Truncate to
    # match `inference_usage.inserted_at`'s precision so we don't miss
    # rows that land on the same microsecond.
    started_at = DateTime.utc_now() |> DateTime.add(-1, :second)

    poll_timeout_ms = Keyword.get(opts, :poll_timeout_ms, @default_poll_timeout_ms)
    poll_interval_ms = Keyword.get(opts, :poll_interval_ms, @default_poll_interval_ms)
    exec_timeout_ms = Keyword.get(opts, :exec_timeout_ms, @default_exec_timeout_ms)

    base = %{harness_id: harness.id, agent: harness.agent, steps: [], duration_ms: 0}

    with {:ok, base} <- step_health(base, harness, exec_timeout_ms),
         {:ok, base} <- step_config_parse(base, harness, exec_timeout_ms),
         {:ok, base} <- step_inference_fire(base, harness, exec_timeout_ms),
         {:ok, base} <-
           step_inference_row(base, harness, started_at, poll_timeout_ms, poll_interval_ms) do
      {:ok, finalize(base, started_mono)}
    else
      {:error, reason, base} ->
        {:error, reason, finalize(base, started_mono)}
    end
  end

  # ── Step 1: health ────────────────────────────────────────────────

  defp step_health(base, harness, timeout_ms) do
    cmd = ["curl", "-sf", "-m", "10", "http://127.0.0.1:#{@gateway_port}/healthz"]

    case Harnesses.exec(harness, cmd) |> with_timeout_label(timeout_ms) do
      {:ok, body} ->
        if String.contains?(body, "\"ok\"") and String.contains?(body, "true") do
          record_step(base, :health, true, "200 ok, body: #{trim(body, 120)}")
        else
          base = record_step(base, :health, false, "200 but unexpected body: #{trim(body, 200)}")
          {:error, :health_check_failed, base}
        end

      {:error, reason} ->
        base = record_step(base, :health, false, "exec failed: #{inspect(reason)}")
        {:error, :health_check_failed, base}
    end
    |> case do
      {:error, _, _} = err -> err
      base -> {:ok, base}
    end
  end

  # ── Step 2: config_parse ──────────────────────────────────────────

  defp step_config_parse(base, harness, _timeout_ms) do
    # One exec; bash loops over the list and prints OK / FAIL per file.
    # `jq empty <file>` parses the JSON and exits 0 if valid, non-zero
    # otherwise — same dependency the entrypoint already relies on
    # (`docker/runtimes/openclaw/entrypoint.sh` uses jq to write the
    # config, so it's guaranteed present in the image).
    bash_script =
      [
        "set -e",
        "for f in #{Enum.join(@config_files, " ")}; do",
        ~S|  if [ ! -f "$f" ]; then echo "MISSING: $f"; exit 1; fi|,
        ~S|  if ! jq empty "$f" >/dev/null 2>&1; then echo "INVALID: $f"; exit 1; fi|,
        ~S|  echo "OK: $f"|,
        "done"
      ]
      |> Enum.join("\n")

    case Harnesses.exec(harness, ["bash", "-c", bash_script]) do
      {:ok, body} ->
        if String.contains?(body, "MISSING:") or String.contains?(body, "INVALID:") do
          base =
            record_step(base, :config_parse, false, "config check failed: #{trim(body, 400)}")

          {:error, :config_parse_failed, base}
        else
          {:ok, record_step(base, :config_parse, true, trim(body, 400))}
        end

      {:error, reason} ->
        base = record_step(base, :config_parse, false, "exec failed: #{inspect(reason)}")
        {:error, :config_parse_failed, base}
    end
  end

  # ── Step 3: inference_fire ────────────────────────────────────────

  # Fire-and-forget: openclaw agent + Anthropic round trip can take
  # 5-15s which exceeds Fly's `/exec` timeout (~10s). Background the
  # agent invocation inside the container and detach it from the
  # exec's stdio so the mothership exec returns immediately while
  # openclaw runs to completion inside the container. The
  # `inference_row` step below polls `inference_usage` for the row
  # the proxy will write when the call lands.
  #
  # Stdout/stderr go to a smoke log on the volume so an operator can
  # tail it after the fact if the row never shows up.
  defp step_inference_fire(base, harness, _timeout_ms) do
    # The whole thing runs under `bash -c <script>` via Harnesses.exec.
    # Inside the script we redirect stdio (the channels the exec is
    # holding open) and background the agent call with `&`. `disown`
    # detaches the job so the shell can exit cleanly even on slow
    # interpreters. `nohup` for good measure.
    msg = shell_escape(@smoke_message)

    script = """
    set -e
    mkdir -p /data/.openclaw
    nohup openclaw agent \
      --session-id #{@smoke_session_id} \
      --thinking off \
      -m #{msg} \
      >> /data/.openclaw/smoke.log 2>&1 < /dev/null &
    disown $! 2>/dev/null || true
    echo "started pid=$!"
    """

    case Harnesses.exec(harness, ["bash", "-c", script]) do
      {:ok, body} ->
        {:ok,
         record_step(
           base,
           :inference_fire,
           true,
           "background: #{trim(String.trim(body), 80)}"
         )}

      {:error, reason} ->
        base =
          record_step(
            base,
            :inference_fire,
            false,
            "background launch failed: #{inspect(reason)}"
          )

        {:error, :inference_fire_failed, base}
    end
  end

  # ── Step 4: inference_row ─────────────────────────────────────────

  defp step_inference_row(base, harness, started_at, poll_timeout_ms, poll_interval_ms) do
    deadline = System.monotonic_time(:millisecond) + poll_timeout_ms

    case poll_for_row(harness.id, started_at, deadline, poll_interval_ms) do
      {:ok, %Usage{} = row} ->
        detail = %{
          model: row.model,
          provider: row.provider,
          upstream_status: row.upstream_status,
          status: row.status,
          cost_cents: row.cost_cents,
          input_tokens: row.input_tokens,
          output_tokens: row.output_tokens,
          cache_read_input_tokens: row.cache_read_input_tokens,
          inserted_at: row.inserted_at
        }

        cond do
          row.status != "ok" ->
            base =
              record_step(base, :inference_row, false, Map.put(detail, :note, "status != ok"))

            {:error, :inference_row_not_ok, base}

          not is_integer(row.upstream_status) or row.upstream_status < 200 or
              row.upstream_status >= 300 ->
            base =
              record_step(
                base,
                :inference_row,
                false,
                Map.put(detail, :note, "upstream_status not 2xx")
              )

            {:error, :inference_row_not_ok, base}

          true ->
            {:ok, record_step(base, :inference_row, true, detail)}
        end

      :timeout ->
        base =
          record_step(
            base,
            :inference_row,
            false,
            "no inference_usage row appeared within #{poll_timeout_ms}ms"
          )

        {:error, :inference_row_missing, base}
    end
  end

  defp poll_for_row(harness_id, started_at, deadline, interval_ms) do
    query =
      from(u in Usage,
        where: u.harness_id == ^harness_id and u.inserted_at >= ^started_at,
        order_by: [desc: u.inserted_at],
        limit: 1
      )

    case Repo.one(query) do
      %Usage{} = row ->
        {:ok, row}

      nil ->
        if System.monotonic_time(:millisecond) >= deadline do
          :timeout
        else
          Process.sleep(interval_ms)
          poll_for_row(harness_id, started_at, deadline, interval_ms)
        end
    end
  end

  # ── helpers ───────────────────────────────────────────────────────

  defp record_step(base, step, ok?, detail) do
    %{base | steps: base.steps ++ [%{step: step, ok: ok?, detail: detail}]}
  end

  defp finalize(base, started_mono) do
    %{base | duration_ms: System.monotonic_time(:millisecond) - started_mono}
  end

  defp trim(s, n) when is_binary(s) do
    if byte_size(s) > n, do: binary_part(s, 0, n) <> "…", else: s
  end

  # exec calls into the adapter may take a long time on a real brain
  # (cold openclaw + Anthropic round trip). The opts here are advisory
  # — the Docker/Fly adapters set their own per-call timeouts — but
  # surfacing the value keeps the contract honest at the boundary.
  defp with_timeout_label(result, _timeout_ms), do: result

  # Quote a value for safe inclusion inside a single-quoted bash word.
  # `nohup bash -c 'openclaw agent ... -m <here>'` runs the inner
  # command in single quotes; embed user-controlled message text using
  # the standard `'\''` escape so a quote in the message can't break out.
  # @smoke_message is "ack" today, but keeping this in place protects
  # the call site against future edits that parameterize the message.
  defp shell_escape(s) when is_binary(s) do
    # Standard POSIX single-quote escape: replace each `'` with
    # `'\''` (close quote, escaped quote, reopen quote). Then wrap
    # the whole thing in single quotes.
    escaped = String.replace(s, "'", "'\\''")
    "'" <> escaped <> "'"
  end
end
