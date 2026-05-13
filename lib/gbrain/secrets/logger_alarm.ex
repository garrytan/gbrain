defmodule GBrain.Secrets.LoggerAlarm do
  @moduledoc """
  Erlang `:logger` handler that scans every emitted log message for
  high-stakes secret shapes (real Anthropic, OpenAI, Fly, Stripe,
  Google OAuth keys) using `GBrain.Secrets.scan/1`. If anything
  matches, files a fatal Sentry capture immediately — this is the
  "code red fire alarm" for residue from a failure in any earlier
  defense layer.

  Attached from `GBrain.Application.start/2` in :prod (so dev logs
  with real keys printed during local debugging don't page).

  Throttling: keep a per-VM ETS table of `{kind, last_seen_at}` so we
  don't paper Sentry with the same kind of leak on every subsequent
  log line. One alert per kind per minute is the right ceiling — that
  preserves "we noticed instantly" while keeping the inbox useful.

  This handler is the LAST line of defense. Layers above it:
   - `GBrain.Machines.@tenant_env_allowlist` (compile-time chokepoint
     on tenant env)
   - `GBrain.Secrets.check_boot_env!/0` (boot-time refuse-to-start)
   - `GBrain.Secrets.drop_boot_secrets/0` (boot-time env cleanup)
   - The inference proxy's request/response sanitization (next
     commit — response header/body redaction)

  If a leak reaches this handler, every layer above it failed.
  """

  alias GBrain.Secrets

  @table :gbrain_secrets_alarm
  # One Sentry event per kind per minute is enough. The point is "we
  # saw something" — not "send 800 events for the same incident."
  @cooldown_ms 60_000

  @doc """
  Attach the handler. Idempotent — if already installed, no-op. Call
  once at app boot.
  """
  @spec attach() :: :ok
  def attach do
    ensure_table()

    case :logger.add_handler(:gbrain_secrets_alarm, __MODULE__, %{
           level: :debug,
           config: %{}
         }) do
      :ok -> :ok
      {:error, {:already_exist, _}} -> :ok
      {:error, reason} -> raise "failed to attach GBrain.Secrets.LoggerAlarm: #{inspect(reason)}"
    end
  end

  @doc """
  `:logger` handler callback. Called for every log message after it
  passes the global level filter. `scan/1` is cheap (~6 regex matches
  on usually-short strings); the cost only spikes when something is
  about to scream anyway.

  We return `:ok` unconditionally — never mutate the log message,
  never block the emission. Side effect (Sentry capture) is best-effort.
  """
  @spec log(:logger.log_event(), :logger.handler_config()) :: :ok
  def log(%{msg: msg, meta: meta} = _event, _config) do
    do_log(msg, meta)
  rescue
    # The handler MUST NOT raise — that would crash the logger
    # supervisor and silently disable logging fleet-wide. Swallow.
    _ -> :ok
  end

  # Defensive clause for the older OTP tuple shape; also catches
  # malformed events from tests.
  def log(_event, _config), do: :ok

  defp do_log(msg, meta) do
    text = IO.iodata_to_binary([msg_to_string(msg), " ", inspect(meta)])

    case Secrets.scan(text) do
      [] ->
        :ok

      [_ | _] = kinds ->
        Enum.each(kinds, &maybe_alert/1)
        :ok
    end
  end

  defp msg_to_string({:string, s}) when is_binary(s), do: s
  defp msg_to_string({:string, iodata}), do: IO.iodata_to_binary(iodata)

  defp msg_to_string({:report, report}) when is_map(report) or is_list(report) do
    inspect(report)
  end

  defp msg_to_string({format, args}) when is_list(args) do
    try do
      :io_lib.format(format, args) |> IO.iodata_to_binary()
    rescue
      _ -> inspect({format, args})
    end
  end

  defp msg_to_string(other), do: inspect(other)

  defp maybe_alert(kind) do
    now = System.monotonic_time(:millisecond)

    fire? =
      case :ets.lookup(@table, kind) do
        [] -> true
        [{^kind, last}] -> now - last >= @cooldown_ms
      end

    if fire? do
      :ets.insert(@table, {kind, now})
      send_sentry(kind)
    end
  end

  defp send_sentry(kind) do
    # Wrap in try/rescue — if Sentry itself errors (unlikely but possible
    # at boot before its supervisor is up), don't take down the logger.
    try do
      if Code.ensure_loaded?(Sentry) and function_exported?(Sentry, :capture_message, 2) do
        Sentry.capture_message("CODE RED: #{kind} key leaked into log stream",
          level: :fatal,
          tags: %{key_leak: Atom.to_string(kind), alarm: "code_red"}
        )
      end
    rescue
      _ -> :ok
    end
  end

  defp ensure_table do
    case :ets.whereis(@table) do
      :undefined ->
        # `:public` + `:named_table` so concurrent log calls from any
        # process can read/write without serializing through one owner.
        :ets.new(@table, [:set, :public, :named_table, read_concurrency: true])

      _ref ->
        :ok
    end
  end
end
