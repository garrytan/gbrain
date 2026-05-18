defmodule GBrain.Inference.Keys do
  @moduledoc """
  Catalog operations for `inference_keys` — the upstream provider
  credentials table. See `docs/plans/inference-keys.md` for the
  full architecture.

  Two callers:

    * `set_byok/3` — wizard / account-page rotation. Soft-deletes the
      current active customer key for `(user, provider)` and inserts
      a new active row carrying the new key.

    * `resolve/2` — proxy hot path. Given `(consumer, provider)`
      returns the active inference_key row whose credential should be
      sent upstream. Customer key wins when present; falls back to
      the system row; returns `:no_provider_key` only if there's
      somehow no system row at all (boot self-check should prevent).
  """

  import Ecto.Query

  alias GBrain.Inference.Key
  alias GBrain.Accounts.User
  alias GBrain.Harnesses.Harness
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  @type consumer :: {:harness, integer()}

  @anthropic_models_url "https://api.anthropic.com/v1/models"
  @openai_models_url "https://api.openai.com/v1/models"

  @doc """
  Insert a new customer BYOK key for `(user, provider)`, soft-deleting
  any prior active row for the same pair. Validates the key against
  the provider's `/v1/models` endpoint before persisting — a bad key
  fails fast rather than landing in the DB only to surface as a 401
  on the next chat call.

  Options:

    * `:validator` — 2-arity fun `(provider, raw_key) -> :ok | {:error, reason}`.
      Defaults to a real HTTP roundtrip via Req. Tests pass a stub.
  """
  @spec set_byok(User.t(), String.t(), String.t(), keyword()) ::
          {:ok, Key.t()}
          | {:error, :invalid_key | :empty_key | {:unknown_provider, String.t()} | term()}
  def set_byok(%User{} = user, provider, raw_key, opts \\ [])
      when is_binary(provider) and is_binary(raw_key) do
    validator = Keyword.get(opts, :validator, &validate_provider_key/2)

    cond do
      provider not in Key.providers() ->
        {:error, {:unknown_provider, provider}}

      String.trim(raw_key) == "" ->
        {:error, :empty_key}

      true ->
        with :ok <- validator.(provider, raw_key) do
          insert_with_rotation(user, provider, raw_key)
        end
    end
  end

  defp insert_with_rotation(%User{id: user_id} = user, provider, raw_key) do
    Repo.transaction(fn ->
      # Soft-delete the current active customer key for this (user, provider).
      from(k in Key,
        where: k.owner_user_id == ^user_id,
        where: k.provider == ^provider,
        where: k.key_source == "customer",
        where: is_nil(k.deleted_at)
      )
      |> Repo.update_all(set: [deleted_at: DateTime.utc_now()])

      # Insert the new active row.
      attrs = %{
        provider: provider,
        key_source: "customer",
        encrypted_key: raw_key,
        owner_user_id: user_id,
        key_hint: key_hint(raw_key),
        label: customer_label(user, provider)
      }

      case %Key{} |> Key.changeset(attrs) |> Repo.insert() do
        {:ok, key} -> key
        {:error, cs} -> Repo.rollback(cs)
      end
    end)
  end

  @doc """
  Resolve the active inference_key for `(consumer, provider)`. Customer
  key wins when present; otherwise the singleton system row for that
  provider; otherwise `:no_provider_key`.

  Used by the inference proxy at call time. Returns the row, not the
  key bytes — caller decides how to extract the secret (decrypt the
  row's `encrypted_key` for customer keys; read Application env for
  system keys).
  """
  @spec resolve(consumer(), atom() | String.t()) :: {:ok, Key.t()} | :no_provider_key
  def resolve(consumer, provider) when is_atom(provider),
    do: resolve(consumer, Atom.to_string(provider))

  def resolve({:harness, harness_id}, provider) when is_binary(provider) do
    case find_customer_key(harness_id, provider) do
      %Key{} = key ->
        {:ok, key}

      nil ->
        case find_system_key(provider) do
          %Key{} = key -> {:ok, key}
          nil -> :no_provider_key
        end
    end
  end

  @doc """
  List every active inference key. Used by the admin catalog view.
  Sorted system rows first, then customer rows by inserted_at desc.
  """
  @spec list_active() :: [Key.t()]
  def list_active do
    from(k in Key,
      where: is_nil(k.deleted_at),
      order_by: [asc: k.key_source, desc: k.inserted_at]
    )
    |> Repo.all()
  end

  @doc """
  Active customer keys owned by `user`, most recently saved first.
  Used by the account page to render "your current BYOK key" without
  reaching for the old `customers.inference_*` columns.
  """
  @spec list_active_for_user(User.t()) :: [Key.t()]
  def list_active_for_user(%User{id: user_id}) do
    from(k in Key,
      where: k.owner_user_id == ^user_id,
      where: k.key_source == "customer",
      where: is_nil(k.deleted_at),
      order_by: [desc: k.inserted_at]
    )
    |> Repo.all()
  end

  @doc """
  Count of customer keys currently active across all users + providers.
  Used by the admin index for the BYOK ticker stat.
  """
  @spec count_active_customer() :: non_neg_integer()
  def count_active_customer do
    from(k in Key,
      where: k.key_source == "customer",
      where: is_nil(k.deleted_at)
    )
    |> Repo.aggregate(:count, :id)
  end

  @doc """
  Soft-delete a key. Caller's responsibility to ensure the key isn't
  the only active one for a harness that's actively making calls —
  otherwise the next call resolves to the system fallback (or fails
  if no system row exists).
  """
  @spec soft_delete(Key.t()) :: {:ok, Key.t()} | {:error, Ecto.Changeset.t()}
  def soft_delete(%Key{} = key) do
    key |> Key.soft_delete_changeset() |> Repo.update()
  end

  # ── Internals ────────────────────────────────────────────────────

  defp find_customer_key(harness_id, provider) do
    from(k in Key,
      join: u in User,
      on: u.id == k.owner_user_id,
      join: o in Org,
      on: o.payor_user_id == u.id,
      join: h in Harness,
      on: h.org_id == o.id,
      where: h.id == ^harness_id,
      where: k.provider == ^provider,
      where: k.key_source == "customer",
      where: is_nil(k.deleted_at),
      limit: 1
    )
    |> Repo.one()
  end

  defp find_system_key(provider) do
    from(k in Key,
      where: k.provider == ^provider,
      where: k.key_source == "system",
      where: is_nil(k.deleted_at),
      limit: 1
    )
    |> Repo.one()
  end

  defp key_hint(raw_key) when is_binary(raw_key) do
    "…" <> String.slice(raw_key, -4, 4)
  end

  defp customer_label(%User{email: email}, provider) when is_binary(email),
    do: "#{email |> String.split("@") |> List.first()} · #{provider}"

  defp customer_label(_, provider), do: "customer · #{provider}"

  # Real validator: round-trip the key against the provider's
  # /v1/models endpoint. Cheap GET, no side effects, no token cost
  # on the customer's account.
  defp validate_provider_key("anthropic", key) do
    Req.get(@anthropic_models_url,
      headers: [
        {"x-api-key", key},
        {"anthropic-version", "2023-06-01"}
      ],
      receive_timeout: 10_000
    )
    |> normalize_validation()
  end

  defp validate_provider_key("openai", key) do
    Req.get(@openai_models_url,
      headers: [{"authorization", "Bearer " <> key}],
      receive_timeout: 10_000
    )
    |> normalize_validation()
  end

  defp normalize_validation({:ok, %Req.Response{status: status}}) when status in 200..299,
    do: :ok

  defp normalize_validation({:ok, %Req.Response{status: 401}}), do: {:error, :invalid_key}
  defp normalize_validation({:ok, %Req.Response{status: 403}}), do: {:error, :invalid_key}

  defp normalize_validation({:ok, %Req.Response{status: status}}),
    do: {:error, {:provider_http, status}}

  defp normalize_validation({:error, reason}), do: {:error, {:network, reason}}
end
