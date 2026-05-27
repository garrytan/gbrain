defmodule GBrain.HarnessControl.SecurityAudit do
  @moduledoc """
  Runtime-agnostic capability for recording a brain's boot-time
  security audit findings.

  Each runtime (openclaw today, hermes later) has its own audit shape
  and parser; this capability is the single mothership-side surface
  that callers (entrypoint log scrapers, the runtime upgrade worker,
  the `mix gbrain.harness.security.audit` task) reach for.

  Dispatches the parse step via `GBrain.Harnesses.<Runtime>.SecurityAudit`
  (looked up by runtime), then inserts one `SecurityFinding` row per
  finding within a single `Multi`. Insert is atomic per audit run: if
  the parse fails the table is untouched; if any row insert fails the
  whole batch rolls back.

  Pattern: **mutation** (per `docs/harness-control.md`). No human
  approval required — boot-time recording is a system operation.

  Authorization: only `:system` (background worker, mix task, or the
  log scraper running as the BEAM process) may record. The agent
  inside the harness never calls this directly.
  """

  import Ecto.Query

  alias Ecto.Multi
  alias GBrain.HarnessControl.{Audit, Authorization}
  alias GBrain.Harnesses.{Harness, SecurityFinding}
  alias GBrain.Repo

  @doc """
  Parse the captured boot output for a brain, then insert one row per
  finding. Returns `{:ok, %{count: N, auto_fixed: A, requires_action: R}}`
  on success; `{:error, reason}` on parse failure or DB error.

  `actor:` opt is required and must be `:system` today.
  """
  @spec record_boot_audit(Harness.t(), String.t(), keyword()) ::
          {:ok,
           %{
             count: non_neg_integer(),
             auto_fixed: non_neg_integer(),
             requires_action: non_neg_integer()
           }}
          | {:error, atom() | Ecto.Changeset.t()}
  def record_boot_audit(%Harness{} = harness, captured_output, opts)
      when is_binary(captured_output) do
    actor = Keyword.fetch!(opts, :actor)

    with :ok <- Authorization.authorize(actor, :security_audit_record, harness),
         parser = parser_for(harness),
         {:ok, parsed} <- parser.extract_json(captured_output),
         findings = parser.to_findings(parsed),
         {:ok, summary} <- insert_findings(harness, findings) do
      Audit.record(harness, actor, :security_audit_record, summary)
      {:ok, summary}
    end
  end

  @doc """
  Return the last N findings for a brain, newest-first. Used by
  operator surfaces (mix task today; settings page next).
  """
  @spec list_recent(Harness.t(), keyword()) :: [SecurityFinding.t()]
  def list_recent(%Harness{id: harness_id}, opts \\ []) do
    limit = Keyword.get(opts, :limit, 50)
    outcome = Keyword.get(opts, :outcome)

    base =
      from f in SecurityFinding,
        where: f.harness_id == ^harness_id,
        order_by: [desc: f.inserted_at],
        limit: ^limit

    query =
      if outcome do
        from f in base, where: f.outcome == ^outcome
      else
        base
      end

    Repo.all(query)
  end

  # ── Internals ───────────────────────────────────────────────────

  defp parser_for(%Harness{agent: :openclaw}),
    do:
      Application.get_env(
        :gbrain,
        :openclaw_security_audit_module,
        GBrain.Harnesses.OpenClaw.SecurityAudit
      )

  defp parser_for(%Harness{agent: other}),
    do: raise(ArgumentError, "no security audit parser registered for agent #{inspect(other)}")

  # All-or-nothing insert. Empty findings list is a valid outcome
  # (clean audit + nothing to auto-fix); just record zero rows and
  # return.
  defp insert_findings(_harness, []), do: {:ok, summary([])}

  defp insert_findings(%Harness{id: harness_id}, findings) do
    multi =
      findings
      |> Enum.with_index()
      |> Enum.reduce(Multi.new(), fn {finding, idx}, acc ->
        attrs =
          finding
          |> Map.put(:harness_id, harness_id)
          |> Map.update(:raw, %{}, &(&1 || %{}))

        Multi.insert(acc, {:finding, idx}, SecurityFinding.create_changeset(attrs))
      end)

    case Repo.transaction(multi) do
      {:ok, _changes} -> {:ok, summary(findings)}
      {:error, _step, reason, _changes} -> {:error, reason}
    end
  end

  defp summary(findings) do
    {auto, required} =
      Enum.split_with(findings, fn
        %{outcome: :auto_fixed} -> true
        _ -> false
      end)

    %{count: length(findings), auto_fixed: length(auto), requires_action: length(required)}
  end
end
