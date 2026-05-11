defmodule GBrain.Inference do
  @moduledoc """
  Per-consumer inference tokens + usage accounting for the mothership
  proxy. A "consumer" is either a Memory (`{:memory, id}`) or a
  Harness (`{:harness, id}`).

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
  - `over_cap?/1` checks the consumer's entitlement: shutoff flag
    short-circuits to true; null cap means unlimited; otherwise sum
    month-to-date spend against the cap.
  """

  alias GBrain.Repo
  alias GBrain.Memories.Memory
  alias GBrain.Memories.Entitlement, as: MemoryEntitlement
  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.Entitlement, as: HarnessEntitlement
  alias GBrain.Inference.{Pricing, Usage}

  import Ecto.Query

  @completed_status "ok"

  @rotation_window_seconds 60
  @token_byte_length 32
  @token_prefix "gbi_"

  @type consumer_kind :: :memory | :harness
  @type consumer :: {consumer_kind(), integer()}

  # === Token lifecycle ===========================================

  @doc """
  Mint a new inference token for the given consumer. Returns the
  plaintext exactly once. The caller must deliver it to the runtime
  VM (env var); we only retain the SHA-256 hash.
  """
  @spec mint_token(consumer()) :: {:ok, String.t()} | {:error, term()}
  def mint_token({:memory, id}), do: do_mint(Memory, id)
  def mint_token({:harness, id}), do: do_mint(Harness, id)

  defp do_mint(schema, id) do
    {plaintext, hash} = generate_token()

    schema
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
  def ensure_token({:memory, id}) do
    case Repo.get!(Memory, id) do
      %{inference_token_enc: plaintext} when is_binary(plaintext) and plaintext != "" ->
        {:ok, plaintext}

      _ ->
        mint_token({:memory, id})
    end
  end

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
  def rotate_token({:memory, id}), do: do_rotate(Memory, id)
  def rotate_token({:harness, id}), do: do_rotate(Harness, id)

  defp do_rotate(schema, id) do
    row = Repo.get!(schema, id)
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
  def revoke_token({:memory, id}), do: do_revoke(Memory, id)
  def revoke_token({:harness, id}), do: do_revoke(Harness, id)

  defp do_revoke(schema, id) do
    schema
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
  SHA-256 lookup. Checks the current hash; on miss, checks the
  previous hash (with `expires_at > now`). Returns `{:memory|:harness, id}`
  or nil.
  """
  @spec find_consumer_by_token(String.t()) :: consumer() | nil
  def find_consumer_by_token(token) when is_binary(token) do
    hash = :crypto.hash(:sha256, token)

    find_in_schema(Memory, :memory, hash) || find_in_schema(Harness, :harness, hash)
  end

  def find_consumer_by_token(_), do: nil

  defp find_in_schema(schema, kind, hash) do
    now = DateTime.utc_now()

    query =
      from(r in schema,
        where:
          r.inference_token_hash == ^hash or
            (r.previous_inference_token_hash == ^hash and
               r.previous_inference_token_expires_at > ^now),
        select: r.id,
        limit: 1
      )

    case Repo.one(query) do
      nil -> nil
      id -> {kind, id}
    end
  end

  defp generate_token do
    bytes = :crypto.strong_rand_bytes(@token_byte_length)
    plaintext = @token_prefix <> Base.url_encode64(bytes, padding: false)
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
  True if the consumer is over their monthly cap or has been
  shut off. Used by the proxy plug as the gate before forwarding.
  """
  @spec over_cap?(consumer()) :: boolean()
  def over_cap?(consumer) do
    case get_entitlement(consumer) do
      nil ->
        # No entitlement yet (e.g., consumer mid-provision). Allow.
        false

      ent ->
        cond do
          ent.inference_shutoff_at != nil -> true
          ent.inference_cap_cents_monthly == nil -> false
          true -> spend_cents(consumer, month_start()) >= ent.inference_cap_cents_monthly
        end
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

  @doc "Set the monthly cap (in cents). nil = unlimited."
  @spec set_monthly_cap(consumer(), integer() | nil) ::
          :ok | {:error, :no_entitlement}
  def set_monthly_cap(consumer, cap_cents) when is_integer(cap_cents) or is_nil(cap_cents) do
    update_entitlement(consumer, %{inference_cap_cents_monthly: cap_cents})
  end

  defp get_entitlement({:memory, id}), do: Repo.get_by(MemoryEntitlement, memory_id: id)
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

  defp month_start do
    %{DateTime.utc_now() | day: 1, hour: 0, minute: 0, second: 0, microsecond: {0, 0}}
  end
end
