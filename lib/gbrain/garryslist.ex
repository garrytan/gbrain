defmodule GBrain.Garryslist do
  @moduledoc """
  Operator-confirm calls to Garry's List.

  This is NOT an MCP/agent client and NOT a brain tool. The brain (via
  its MCP connection to GL) can only *propose* a change set. Applying or
  reverting one happens exclusively here, server-side, triggered by a
  human clicking Confirm/Revert in the workspace chat. The AI can never
  reach these endpoints.

  Auth: a dedicated per-brain GL ApiKey scoped `change_sets:read` +
  `change_sets:write` (NOT the shared tools_key, NOT the container's
  MCP/propose token). Only the GL-team brain's gbrain server holds this;
  it is never injected into the brain container.

  Config: `config :gbrain, :garryslist, base_url:, write_token:`.
  """

  require Logger

  @type result :: {:ok, map()} | {:error, String.t()}

  @spec apply_change_set(integer() | String.t(), String.t() | nil, keyword()) :: result()
  def apply_change_set(id, actor_email \\ nil, opts \\ []),
    do: post("apply", id, actor_email, opts)

  @spec revert_change_set(integer() | String.t(), String.t() | nil, keyword()) :: result()
  def revert_change_set(id, actor_email \\ nil, opts \\ []),
    do: post("revert", id, actor_email, opts)

  @spec reject_change_set(integer() | String.t(), String.t() | nil, keyword()) :: result()
  def reject_change_set(id, actor_email \\ nil, opts \\ []),
    do: post("reject", id, actor_email, opts)

  @doc """
  Read-only metadata for the inline card: status, severity, consequence
  preview. GL is the source of truth — the card never infers apply-state
  from the brain's prose, which is what caused phantom/stale cards.
  """
  @spec get_change_set(integer() | String.t(), keyword()) :: result()
  def get_change_set(id, opts \\ []) do
    cfg = Application.get_env(:gbrain, :garryslist, [])
    base = cfg[:base_url]
    key = cfg[:write_token]

    with :ok <- validate_endpoint(base, key) do
      url = String.trim_trailing(base, "/") <> "/api/change_sets/#{id}"

      req_opts =
        [
          url: url,
          method: :get,
          headers: [{"authorization", "Bearer " <> key}],
          # No retry: this runs in the LiveView mount/render path. A slow
          # or 500ing GL must fail fast to the resilient proposed-card
          # fallback, never block render with Req's backoff (~7s).
          retry: false,
          receive_timeout: Keyword.get(opts, :timeout, 15_000)
        ]
        |> Keyword.merge(cfg[:req_options] || [])
        |> Keyword.merge(Keyword.get(opts, :req_options, []))

      case Req.request(req_opts) do
        {:ok, %Req.Response{status: s, body: b}} when s in 200..299 ->
          {:ok, normalize(b)}

        {:ok, %Req.Response{status: s, body: b}} ->
          {:error, redact(message_from(b) || "Garry's List returned HTTP #{s}", key)}

        {:error, exn} ->
          {:error, "Could not reach Garry's List: " <> redact(Exception.message(exn), key)}
      end
    end
  end

  @doc """
  Upload an operator-attached image. POSTs the file (multipart) to
  `/api/uploads`; GL stores it and returns `{:ok, %{"url" => "/uploads/…"}}`.
  The caller drops that URL into the chat so the brain can later be told
  "use that image as the logo for org X".
  """
  @spec upload_file(binary(), String.t(), keyword()) :: result()
  def upload_file(bytes, content_type, opts \\ []) do
    cfg = Application.get_env(:gbrain, :garryslist, [])
    base = cfg[:base_url]
    key = cfg[:write_token]

    with :ok <- validate_endpoint(base, key) do
      url = String.trim_trailing(base, "/") <> "/api/uploads"

      req_opts =
        [
          url: url,
          method: :post,
          headers: [{"authorization", "Bearer " <> key}],
          form_multipart: [file: {bytes, filename: "upload", content_type: content_type}],
          receive_timeout: Keyword.get(opts, :timeout, 60_000)
        ]
        |> Keyword.merge(cfg[:req_options] || [])
        |> Keyword.merge(Keyword.get(opts, :req_options, []))

      case Req.request(req_opts) do
        {:ok, %Req.Response{status: s, body: b}} when s in 200..299 ->
          {:ok, normalize(b)}

        {:ok, %Req.Response{status: s, body: b}} ->
          {:error, redact(message_from(b) || "Garry's List returned HTTP #{s}", key)}

        {:error, exn} ->
          {:error, "Could not reach Garry's List: " <> redact(Exception.message(exn), key)}
      end
    end
  end

  defp post(action, id, actor_email, opts) do
    cfg = Application.get_env(:gbrain, :garryslist, [])
    base = cfg[:base_url]
    key = cfg[:write_token]

    with :ok <- validate_endpoint(base, key) do
      url = String.trim_trailing(base, "/") <> "/api/change_sets/#{id}/#{action}"
      body = if actor_email, do: %{actor_email: actor_email}, else: %{}

      req_opts =
        [
          url: url,
          method: :post,
          json: body,
          headers: [{"authorization", "Bearer " <> key}],
          receive_timeout: Keyword.get(opts, :timeout, 60_000)
        ]
        |> Keyword.merge(cfg[:req_options] || [])
        |> Keyword.merge(Keyword.get(opts, :req_options, []))

      case Req.request(req_opts) do
        {:ok, %Req.Response{status: s, body: b}} when s in 200..299 ->
          {:ok, normalize(b)}

        {:ok, %Req.Response{status: s, body: b}} ->
          {:error, redact(message_from(b) || "Garry's List returned HTTP #{s}", key)}

        {:error, exn} ->
          # NEVER inspect(exn): a Req/Mint exception can embed the request
          # struct, which carries the Authorization: Bearer <token> header.
          # Message-only, then belt-and-suspenders redaction.
          msg = redact(Exception.message(exn), key)
          Logger.error("[Garryslist] #{action} ##{id} failed: #{msg}")
          {:error, "Could not reach Garry's List: #{msg}"}
      end
    end
  end

  # Defensive: even if some upstream string ever interpolates the token,
  # never let it escape this module into logs or the chat.
  defp redact(str, key) when is_binary(str) and is_binary(key) and key != "",
    do: String.replace(str, key, "[REDACTED]")

  defp redact(str, _), do: str

  # Gate every outbound call: bridge configured AND scheme is safe. Returns
  # :ok or {:error, msg}, so each entry point can `with :ok <- validate_endpoint(...) do`
  # and let an unset/unsafe config fall through with a caller-actionable message.
  defp validate_endpoint(base, key) do
    cond do
      not is_binary(base) or base == "" or not is_binary(key) or key == "" ->
        {:error, "Garry's List bridge is not configured."}

      not safe_base?(base) ->
        {:error,
         "Garry's List base_url must use https:// (or http://localhost in dev). " <>
           "Refusing to send a Bearer token in plaintext."}

      true ->
        :ok
    end
  end

  # Hard scheme gate. base_url is operator/secrets-supplied; if it ever drifts
  # to http://, the bearer write_token would cross the wire in plaintext on
  # every Confirm — a catastrophic credential leak. https only in any non-dev
  # env; localhost/127.0.0.1/host.docker.internal over http is allowed for the
  # local dev loop.
  defp safe_base?(base) when is_binary(base) do
    cond do
      String.starts_with?(base, "https://") -> true
      Mix.env() == :dev and local_http?(base) -> true
      true -> false
    end
  end

  defp safe_base?(_), do: false

  defp local_http?(base) do
    String.starts_with?(base, "http://localhost") or
      String.starts_with?(base, "http://127.0.0.1") or
      String.starts_with?(base, "http://host.docker.internal")
  end

  defp normalize(b) when is_binary(b) do
    case Jason.decode(b) do
      {:ok, m} -> m
      _ -> %{"status" => "ok"}
    end
  end

  defp normalize(b) when is_map(b), do: b
  defp normalize(_), do: %{"status" => "ok"}

  defp message_from(b) when is_binary(b) do
    case Jason.decode(b) do
      {:ok, %{"message" => m}} -> m
      _ -> nil
    end
  end

  defp message_from(%{"message" => m}), do: m
  defp message_from(_), do: nil
end
