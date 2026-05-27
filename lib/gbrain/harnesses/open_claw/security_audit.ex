defmodule GBrain.Harnesses.OpenClaw.SecurityAudit do
  @moduledoc """
  openclaw-runtime-specific `openclaw security audit --fix --json`
  parsing.

  The entrypoint inside the brain container runs the audit and emits
  the JSON wrapped in sentinel lines:

      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON BEGIN
      { ...openclaw JSON... }
      [entrypoint] GBRAIN_SECURITY_AUDIT_JSON END

  This module:

    1. Extracts the JSON block from a captured stream of boot output.
    2. Parses it into a normalised list of findings shaped like the
       `GBrain.Harnesses.SecurityFinding` schema.

  The shape openclaw emits with `--fix --json`:

      {
        "fix": {
          "ok": true,
          "actions": [{"checkId": "...", "summary": "..."} ...]
        },
        "report": {
          "summary": {...},
          "findings": [
            {"checkId": "...", "severity": "warning", "summary": "...",
             "detail": "...", ...}
            ...
          ]
        }
      }

  Mapping rules:

    - Each `fix.actions[]` entry becomes a finding with
      `outcome: :auto_fixed`.
    - Each `report.findings[]` entry becomes a finding with
      `outcome: :requires_action`. (openclaw `--fix` runs the fix
      first, then the audit; remaining findings are by definition the
      ones `--fix` couldn't / wouldn't touch.)

  No mothership-side dependency on openclaw's exact JSON shape beyond
  these two arrays: extra keys flow into the `:raw` map of each
  finding row so a future renderer can pick them up without a
  re-parse.
  """

  @begin_marker "GBRAIN_SECURITY_AUDIT_JSON BEGIN"
  @end_marker "GBRAIN_SECURITY_AUDIT_JSON END"

  @type finding :: %{
          runtime: :openclaw,
          check_id: String.t(),
          severity: :info | :warning | :critical,
          summary: String.t(),
          outcome: :auto_fixed | :requires_action,
          raw: map()
        }

  @doc """
  Pull the JSON block out of captured boot output and return the
  parsed map, or `{:error, reason}` if the markers aren't present /
  the JSON doesn't parse.

  The markers are matched on whole lines so any prefix the entrypoint
  printer added (`[entrypoint] `, a supervisord tag, …) on the marker
  line itself doesn't leak into the JSON body.
  """
  @spec extract_json(String.t()) ::
          {:ok, map()} | {:error, :no_marker | :unterminated | :invalid_json}
  def extract_json(output) when is_binary(output) do
    with {:ok, json_body} <- carve_block(output),
         {:ok, parsed} <- decode(json_body) do
      {:ok, parsed}
    end
  end

  defp carve_block(output) do
    lines = String.split(output, "\n")

    case Enum.find_index(lines, &String.contains?(&1, @begin_marker)) do
      nil ->
        {:error, :no_marker}

      begin_idx ->
        after_begin = Enum.drop(lines, begin_idx + 1)

        case Enum.find_index(after_begin, &String.contains?(&1, @end_marker)) do
          nil ->
            {:error, :unterminated}

          end_idx ->
            body =
              after_begin
              |> Enum.take(end_idx)
              |> Enum.join("\n")
              |> String.trim()

            {:ok, body}
        end
    end
  end

  defp decode(body) do
    case Jason.decode(body) do
      {:ok, parsed} -> {:ok, parsed}
      {:error, %Jason.DecodeError{}} -> {:error, :invalid_json}
    end
  end

  @doc """
  Convert a parsed openclaw audit map into a flat list of finding
  rows. Safe against missing/empty `fix` or `report` keys (openclaw
  versions that change the shape just drop the relevant section).
  """
  @spec to_findings(map()) :: [finding()]
  def to_findings(parsed) when is_map(parsed) do
    auto_fixed = parsed |> get_in(["fix", "actions"]) |> List.wrap()
    remaining = parsed |> get_in(["report", "findings"]) |> List.wrap()

    Enum.map(auto_fixed, &normalise(&1, :auto_fixed)) ++
      Enum.map(remaining, &normalise(&1, :requires_action))
  end

  defp normalise(row, outcome) when is_map(row) do
    %{
      runtime: :openclaw,
      check_id: row |> Map.get("checkId") |> to_string_or_default("unknown"),
      severity: row |> Map.get("severity") |> normalise_severity(),
      summary: row |> Map.get("summary") |> to_string_or_default("(no summary)"),
      outcome: outcome,
      raw: row
    }
  end

  # openclaw uses lowercase severity strings; map unknowns to :warning
  # (don't crash on a future severity string we haven't seen).
  defp normalise_severity("info"), do: :info
  defp normalise_severity("warning"), do: :warning
  defp normalise_severity("critical"), do: :critical
  defp normalise_severity(_), do: :warning

  defp to_string_or_default(nil, default), do: default
  defp to_string_or_default(value, _default) when is_binary(value), do: value
  defp to_string_or_default(value, _default), do: to_string(value)
end
