defmodule GBrain.Inference do
  @moduledoc """
  Per-consumer inference tokens + usage accounting for the mothership
  proxy. A "consumer" is a Harness (`{:harness, id}`).

  ## Token lifecycle

  - **mint** at provision time. Plaintext returned exactly once;
    only the SHA-256 hash is persisted from there on.
  - **rotate** moves the current hash to `previous_inference_token_hash`
    with a 60-second expiry; both old and new tokens are valid in
    that window so in-flight requests don't 401 during a restart.
  - **revoke** nulls both hashes; next call returns 401.

  ## Usage + cap

  - Every call appends a row to `inference_usage`. Idempotency-Key
    headers collapse retries via the unique partial index.
  - `spend_cents/2` joins `inference_pricing` to compute total cost
    for a window. Pricing is read at query time, so price corrections
    apply retroactively without backfill.
  - `shutoff?/1` checks the consumer's entitlement: true when an
    operator has set `inference_shutoff_at`. The proxy uses this as
    the only gate before forwarding — no auto-cap.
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

  # === Token lifecycle ===========================================

  @doc """
  Mint a new inference token for the given consumer. Returns the
  plaintext exactly once. The caller must deliver it to the runtime
  VM (env var); we only retain the SHA-256 hash.
  """
  @spec mint_token(consumer()) :: {:ok, String.t()} | {:error, term()}
  def mint_token({:harness, id}), do: do_mint(id)

  defp do_mint(id) do
    {plaintext, hash} = generate_token()

    Harness
    |> Repo.get!(id)
    |> Ecto.Changeset.change(%{
      inference_token_hash: hash,
      inference_token_enc: plaintext,
      previous_inference_token_hash: nil,
      previous_inference_token_expires_at: nil
    })
    |> Repo.update()
    |> case do
      {:ok, _row} -> {:ok, plaintext}
      {:error, _} = err -> err
    end
  end

  @doc """
  Idempotent mint. If the consumer already has a current token, return
  its plaintext (decrypted from `inference_token_enc`). Otherwise mint
  a new one. Used by provisioning code that needs to know the plaintext
  to inject as an env var — safe to call on every restart.
  """
  @spec ensure_token(consumer()) :: {:ok, String.t()} | {:error, term()}
  def ensure_token({:harness, id}) do
    case Repo.get!(Harness, id) do
      %{inference_token_enc: plaintext} when is_binary(plaintext) and plaintext != "" ->
        {:ok, plaintext}

      _ ->
        mint_token({:harness, id})
    end
  end

  @doc """
  Rotate the consumer's token. Current hash becomes the previous
  hash (with a 60s expiry); a new token is minted. Both are valid
  during the rotation window.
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
      inference_token_hash: new_hash,
      inference_token_enc: plaintext,
      previous_inference_token_hash: row.inference_token_hash,
      previous_inference_token_expires_at: expires_at
    })
    |> Repo.update()
    |> case do
      {:ok, _row} -> {:ok, plaintext}
      {:error, _} = err -> err
    end
  end

  @doc """
  Revoke the consumer's token. Next call from the runtime returns
  401. Idempotent.
  """
  @spec revoke_token(consumer()) :: :ok
  def revoke_token({:harness, id}), do: do_revoke(id)

  defp do_revoke(id) do
    Harness
    |> Repo.get!(id)
    |> Ecto.Changeset.change(%{
      inference_token_hash: nil,
      inference_token_enc: nil,
      previous_inference_token_hash: nil,
      previous_inference_token_expires_at: nil
    })
    |> Repo.update!()

    :ok
  end

  @doc """
  SHA-256 lookup of a consumer token. Checks current hash; on miss,
  checks the previous hash within its expiry window. Returns
  `{:harness, id}` or nil. Token prefix (`gbi_h_…`) is required.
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
          r.inference_token_hash == ^hash or
            (r.previous_inference_token_hash == ^hash and
               r.previous_inference_token_expires_at > ^now),
        select: r.id,
        limit: 1
      )

    case Repo.one(query) do
      nil -> nil
      id -> {:harness, id}
    end
  end

  # === BYOK lookup =================================================
  #
  # Resolve the consumer's customer-provided inference key. The proxy
  # uses this to decide whether to substitute the customer's key for
  # the platform's. See docs/plans/byok.md.

  @doc """
  Look up the customer-provided inference key for this consumer.
  Returns `{:ok, key}` when the consumer's owning user has a key on
  file AND its provider matches the requested one; otherwise `:none`.

  Resolution chain: `{:harness, id}` → Harness → Org → payor User →
  Customer → inference_key. Any missing link returns `:none` and the
  caller falls back to the platform key.
  """
  @spec byok_key(consumer(), atom() | String.t()) :: {:ok, String.t()} | :none
  def byok_key({:harness, harness_id}, provider) do
    case load_byok_customer(harness_id) do
      nil -> :none
      customer -> GBrain.Customers.inference_key(customer, provider)
    end
  end

  @doc """
  True if the consumer has *any* BYOK key on file. Used by the proxy
  to decide whether to skip the platform shutoff gate (BYOK customers
  are paying their provider direct; the platform cap doesn't apply).
  """
  @spec byok?(consumer()) :: boolean()
  def byok?({:harness, harness_id}) do
    case load_byok_customer(harness_id) do
      %{inference_provider: p} when is_binary(p) and p != "" -> true
      _ -> false
    end
  end

  defp load_byok_customer(harness_id) do
    query =
      from(h in Harness,
        join: o in GBrain.Orgs.Org,
        on: o.id == h.org_id,
        join: c in GBrain.Customers.Customer,
        on: c.user_id == o.payor_user_id,
        where: h.id == ^harness_id,
        select: c
      )

    Repo.one(query)
  end

  defp generate_token do
    bytes = :crypto.strong_rand_bytes(@token_byte_length)
    plaintext = @harness_prefix <> Base.url_encode64(bytes, padding: false)
    hash = :crypto.hash(:sha256, plaintext)
    {plaintext, hash}
  end

  # === Usage recording ==========================================

  @doc """
  Append a row to `inference_usage`. When `attrs.idempotency_key` is
  present and the same (consumer, key) pair has already been
  recorded, returns the existing row instead of inserting a duplicate.
  """
  @spec record_call(consumer(), map()) :: {:ok, Usage.t()} | {:error, term()}
  def record_call({kind, id}, attrs) do
    attrs =
      attrs
      |> Map.put(:consumer_type, Atom.to_string(kind))
      |> Map.put(:consumer_id, id)

    case Map.get(attrs, :idempotency_key) do
      key when is_binary(key) ->
        insert_idempotent(attrs, key, kind, id)

      _ ->
        %Usage{}
        |> Usage.changeset(attrs)
        |> Repo.insert()
    end
  end

  defp insert_idempotent(attrs, key, kind, id) do
    consumer_type = Atom.to_string(kind)

    case %Usage{}
         |> Usage.changeset(attrs)
         |> Repo.insert(
           on_conflict: :nothing,
           conflict_target:
             {:unsafe_fragment,
              ~s|("consumer_type", "consumer_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL|}
         ) do
      {:ok, %Usage{id: nil}} ->
        # Conflict — fetch the existing row.
        Usage
        |> where([u], u.consumer_type == ^consumer_type)
        |> where([u], u.consumer_id == ^id)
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
  Total cents the consumer has spent on completed (`status: "ok"`)
  calls since `since`. Aggregates tokens per (provider, model) in SQL,
  then multiplies by hardcoded rates in Elixir — no pricing JOIN,
  no empty-table footgun.
  """
  @spec spend_cents(consumer(), DateTime.t()) :: integer()
  def spend_cents({kind, id}, %DateTime{} = since) do
    consumer_type = Atom.to_string(kind)

    from(u in Usage,
      where: u.consumer_type == ^consumer_type,
      where: u.consumer_id == ^id,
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
  True if the consumer has been shut off — either manually by an
  operator, or automatically by `maybe_auto_shutoff/1` after spend
  crossed the per-entitlement threshold. The proxy uses this as the
  only gate before forwarding.
  """
  @spec shutoff?(consumer()) :: boolean()
  def shutoff?(consumer) do
    case get_entitlement(consumer) do
      nil -> false
      ent -> ent.inference_shutoff_at != nil
    end
  end

  @doc """
  Set the kill-switch for a consumer. Returns `{:error, :no_entitlement}`
  if the consumer has no entitlement row (e.g., still mid-provision) —
  callers can't silently assume the protection landed.
  """
  @spec shutoff(consumer(), String.t()) :: :ok | {:error, :no_entitlement}
  def shutoff(consumer, reason) when is_binary(reason) do
    update_entitlement(consumer, %{
      inference_shutoff_at: now(),
      inference_shutoff_reason: reason
    })
  end

  @doc "Clear the kill-switch."
  @spec clear_shutoff(consumer()) :: :ok | {:error, :no_entitlement}
  def clear_shutoff(consumer) do
    update_entitlement(consumer, %{
      inference_shutoff_at: nil,
      inference_shutoff_reason: nil
    })
  end

  # === Auto-shutoff ==============================================

  @doc """
  Called after every successfully-recorded inference call. Checks
  whether this consumer's month-to-date spend has crossed the
  entitlement's threshold; if so, trips the breaker and returns the
  trip details so the caller (the proxy) can dispatch an operator
  alert. Idempotent — once shut off, the next call's `shutoff?` guard
  short-circuits before this ever runs.

  Threshold resolution:

    1. Read `entitlement.threshold_cents`. Nil → fall back to the
       system-wide floor at `config :gbrain, :inference,
       :max_threshold_cents` (defaults to 100_000 = $1000).
    2. Clamp to that same floor either way, so a fat-fingered plan
       value can't accidentally widen the cap past the safety floor.

  Returns `:ok` if nothing tripped, or `{:tripped, %{spend_cents,
  threshold_cents, window_started_at}}` on a fresh trip. The caller
  owns the side-effect (email staff, page oncall, whatever). This
  module stays in the data layer.

  Read failures / entitlement-update failures are logged but never
  raised — bookkeeping must not break the proxy.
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
    threshold = effective_threshold_cents(ent.threshold_cents)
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
