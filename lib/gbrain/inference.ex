defmodule GBrain.Inference do
  @moduledoc """
  Per-tenant inference proxy tokens + usage accounting. The tenant is a
  Harness; `{:harness, id}` is the consumer in any function below that
  takes one.

  ## Proxy token lifecycle

  - **mint** at provision time. Plaintext returned exactly once;
    only the SHA-256 hash is persisted from there on.
  - **rotate** moves the current hash to `previous_proxy_token_hash`
    with a 60-second expiry; both old and new tokens are valid in
    that window so in-flight requests don't 401 during a restart.
  - **revoke** nulls both hashes; next call returns 401.

  ## Usage + cap

  - Every call appends a row to `inference_usage`. Idempotency-Key
    headers collapse retries via the unique partial index.
  - `spend_cents/2` aggregates tokens then applies `Pricing` in Elixir.
  - `shutoff?/1` checks the harness's entitlement: true when an
    operator has set `inference_shutoff_at`. The proxy uses this as
    the only gate before forwarding.

  ## Attribution

  Each `inference_usage` row carries `paid_by_org_id`. NULL = the env
  system key paid (we eat the cost). Populated = that org's customer key
  paid. The proxy stamps this at write time; it never changes after.

  Customer customer keys live in per-vendor tables — see
  `GBrain.Inference.Anthropic.Keys` and `GBrain.Inference.OpenAI.Keys`.
  System keys live in env via Application config; they have no DB row.
  """

  alias GBrain.Repo
  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.Entitlement, as: HarnessEntitlement
  alias GBrain.Inference.{Pricing, Usage}

  import Ecto.Query

  @completed_status "ok"

  @rotation_window_seconds 60
  @token_byte_length 32
  @harness_prefix "gbi_h_"

  @type consumer_kind :: :harness
  @type consumer :: {consumer_kind(), integer()}

  # === Proxy token lifecycle =====================================

  @doc """
  Mint a new proxy token for the harness. Returns the plaintext
  exactly once; the caller delivers it to the runtime VM. We retain
  only the SHA-256 hash.
  """
  @spec mint_token(consumer()) :: {:ok, String.t()} | {:error, term()}
  def mint_token({:harness, id}), do: do_mint(id)

  defp do_mint(id) do
    {plaintext, hash} = generate_token()

    Harness
    |> Repo.get!(id)
    |> Ecto.Changeset.change(%{
      proxy_token_hash: hash,
      proxy_token_enc: plaintext,
      previous_proxy_token_hash: nil,
      previous_proxy_token_expires_at: nil
    })
    |> Repo.update()
    |> case do
      {:ok, _row} -> {:ok, plaintext}
      {:error, _} = err -> err
    end
  end

  @doc """
  Idempotent mint. If the harness already has a current token, return
  its plaintext. Otherwise mint a new one. Safe to call on every
  provision restart.
  """
  @spec ensure_token(consumer()) :: {:ok, String.t()} | {:error, term()}
  def ensure_token({:harness, id}) do
    case Repo.get!(Harness, id) do
      %{proxy_token_enc: plaintext} when is_binary(plaintext) and plaintext != "" ->
        {:ok, plaintext}

      _ ->
        mint_token({:harness, id})
    end
  end

  @doc """
  Rotate the harness's proxy token. Current hash becomes the previous
  hash (60s expiry); a new token is minted. Both are valid in the
  rotation window.
  """
  @spec rotate_token(consumer()) :: {:ok, String.t()} | {:error, term()}
  def rotate_token({:harness, id}), do: do_rotate(id)

  defp do_rotate(id) do
    row = Repo.get!(Harness, id)
    {plaintext, new_hash} = generate_token()

    expires_at =
      DateTime.utc_now()
      |> DateTime.add(@rotation_window_seconds, :second)
      |> DateTime.truncate(:microsecond)

    row
    |> Ecto.Changeset.change(%{
      proxy_token_hash: new_hash,
      proxy_token_enc: plaintext,
      previous_proxy_token_hash: row.proxy_token_hash,
      previous_proxy_token_expires_at: expires_at
    })
    |> Repo.update()
    |> case do
      {:ok, _row} -> {:ok, plaintext}
      {:error, _} = err -> err
    end
  end

  @doc """
  Revoke the harness's proxy token. Next call from the runtime returns
  401. Idempotent.
  """
  @spec revoke_token(consumer()) :: :ok
  def revoke_token({:harness, id}), do: do_revoke(id)

  defp do_revoke(id) do
    Harness
    |> Repo.get!(id)
    |> Ecto.Changeset.change(%{
      proxy_token_hash: nil,
      proxy_token_enc: nil,
      previous_proxy_token_hash: nil,
      previous_proxy_token_expires_at: nil
    })
    |> Repo.update!()

    :ok
  end

  @doc """
  SHA-256 lookup of a proxy token. Checks current hash; on miss,
  checks the previous hash within its expiry window. Returns
  `{:harness, id}` or nil.
  """
  @spec find_consumer_by_token(String.t()) :: consumer() | nil
  def find_consumer_by_token(@harness_prefix <> _ = token), do: find_harness(token)
  def find_consumer_by_token(_), do: nil

  defp find_harness(token) do
    hash = :crypto.hash(:sha256, token)
    now = DateTime.utc_now()

    query =
      from(r in Harness,
        where:
          r.proxy_token_hash == ^hash or
            (r.previous_proxy_token_hash == ^hash and
               r.previous_proxy_token_expires_at > ^now),
        select: r.id,
        limit: 1
      )

    case Repo.one(query) do
      nil -> nil
      id -> {:harness, id}
    end
  end

  defp generate_token do
    bytes = :crypto.strong_rand_bytes(@token_byte_length)
    plaintext = @harness_prefix <> Base.url_encode64(bytes, padding: false)
    hash = :crypto.hash(:sha256, plaintext)
    {plaintext, hash}
  end

  # === Usage recording ==========================================

  @doc """
  Append a row to `inference_usage` for the harness. Idempotency-Key
  collapses duplicate retries.

  `paid_by_org_id` is provided by the proxy (NULL = system paid).
  Tests that don't care can omit it and get NULL.
  """
  @spec record_call(consumer(), map()) :: {:ok, Usage.t()} | {:error, term()}
  def record_call({:harness, id}, attrs) do
    attrs = Map.put(attrs, :harness_id, id)

    case Map.get(attrs, :idempotency_key) do
      key when is_binary(key) ->
        insert_idempotent(attrs, key, id)

      _ ->
        %Usage{}
        |> Usage.changeset(attrs)
        |> Repo.insert()
    end
  end

  defp insert_idempotent(attrs, key, harness_id) do
    case %Usage{}
         |> Usage.changeset(attrs)
         |> Repo.insert(
           on_conflict: :nothing,
           conflict_target:
             {:unsafe_fragment,
              ~s|("harness_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL|}
         ) do
      {:ok, %Usage{id: nil}} ->
        Usage
        |> where([u], u.harness_id == ^harness_id)
        |> where([u], u.idempotency_key == ^key)
        |> Repo.one()
        |> case do
          nil -> {:error, :idempotency_lookup_failed}
          row -> {:ok, row}
        end

      other ->
        other
    end
  end

  # === Spend + cap ==============================================

  @doc """
  Total cents the harness has spent on completed calls since `since`.
  Aggregates tokens per (provider, model) in SQL, applies `Pricing`
  rates in Elixir.
  """
  @spec spend_cents(consumer(), DateTime.t()) :: integer()
  def spend_cents({:harness, id}, %DateTime{} = since) do
    from(u in Usage,
      where: u.harness_id == ^id,
      where: u.inserted_at >= ^since,
      where: u.status == @completed_status,
      group_by: [u.provider, u.model],
      select: %{
        provider: u.provider,
        model: u.model,
        input_tokens: type(coalesce(sum(u.input_tokens), 0), :integer),
        output_tokens: type(coalesce(sum(u.output_tokens), 0), :integer),
        cache_read_input_tokens: type(coalesce(sum(u.cache_read_input_tokens), 0), :integer),
        cache_creation_input_tokens:
          type(coalesce(sum(u.cache_creation_input_tokens), 0), :integer)
      }
    )
    |> Repo.all()
    |> Enum.reduce(0, fn row, acc -> acc + Pricing.cost_cents(row) end)
  end

  @doc """
  True if the harness has been shut off — manually or by
  `maybe_auto_shutoff/1` crossing the threshold.
  """
  @spec shutoff?(consumer()) :: boolean()
  def shutoff?(consumer) do
    case get_entitlement(consumer) do
      nil -> false
      ent -> ent.inference_shutoff_at != nil
    end
  end

  @spec shutoff(consumer(), String.t()) :: :ok | {:error, :no_entitlement}
  def shutoff(consumer, reason) when is_binary(reason) do
    update_entitlement(consumer, %{
      inference_shutoff_at: now(),
      inference_shutoff_reason: reason
    })
  end

  @spec clear_shutoff(consumer()) :: :ok | {:error, :no_entitlement}
  def clear_shutoff(consumer) do
    update_entitlement(consumer, %{
      inference_shutoff_at: nil,
      inference_shutoff_reason: nil
    })
  end

  # === Auto-shutoff ==============================================

  @doc """
  Called after every successfully-recorded inference call. Trips the
  shutoff breaker if month-to-date spend has crossed the entitlement
  threshold. Returns the trip details on a fresh trip so the caller
  can fire an operator alert; idempotent once shut off.

  Failures (DB hiccup, etc) are logged but never raised — bookkeeping
  must not break the proxy.
  """
  @spec maybe_auto_shutoff(consumer()) ::
          :ok
          | {:tripped,
             %{
               spend_cents: integer(),
               threshold_cents: integer(),
               window_started_at: DateTime.t()
             }}
  def maybe_auto_shutoff(consumer) do
    case get_entitlement(consumer) do
      nil -> :ok
      %{inference_shutoff_at: %DateTime{}} -> :ok
      ent -> check_and_trip(consumer, ent)
    end
  rescue
    err ->
      require Logger

      Logger.error(
        "[inference] maybe_auto_shutoff failed (consumer=#{inspect(consumer)}): " <>
          Exception.format(:error, err, __STACKTRACE__)
      )

      :ok
  end

  defp check_and_trip(consumer, ent) do
    threshold = effective_threshold_cents(ent.allowance_cents)
    window_start = month_start()
    spend = spend_cents(consumer, window_start)

    if spend >= threshold do
      reason =
        "auto: $#{div(spend, 100)}.#{rem(spend, 100) |> Integer.to_string() |> String.pad_leading(2, "0")} " <>
          "exceeded monthly threshold $#{div(threshold, 100)}"

      :ok = shutoff(consumer, reason)

      {:tripped,
       %{
         spend_cents: spend,
         threshold_cents: threshold,
         window_started_at: window_start
       }}
    else
      :ok
    end
  end

  @doc false
  @spec effective_threshold_cents(integer() | nil) :: integer()
  def effective_threshold_cents(nil), do: configured_floor()

  def effective_threshold_cents(plan_value) when is_integer(plan_value),
    do: min(plan_value, configured_floor())

  defp configured_floor do
    Application.get_env(:gbrain, :inference, [])
    |> Keyword.get(:max_threshold_cents, 100_000)
  end

  defp month_start do
    %{year: y, month: m} = DateTime.utc_now()
    {:ok, dt} = DateTime.new(Date.new!(y, m, 1), ~T[00:00:00.000000], "Etc/UTC")
    dt
  end

  defp get_entitlement({:harness, id}), do: Repo.get_by(HarnessEntitlement, harness_id: id)

  defp update_entitlement(consumer, attrs) do
    case get_entitlement(consumer) do
      nil ->
        {:error, :no_entitlement}

      ent ->
        ent |> Ecto.Changeset.change(attrs) |> Repo.update!()
        :ok
    end
  end

  defp now do
    DateTime.utc_now() |> DateTime.truncate(:microsecond)
  end
end
