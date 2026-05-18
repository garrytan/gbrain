defmodule GBrain.Inference.Anthropic.Keys do
  @moduledoc """
  Anthropic customer-key catalog operations.

  Two main callers:

    * `set_customer_key/3` — wizard / account-page rotation. Soft-deletes the
      current active customer key for the user's org, inserts a new
      active row, and auto-attaches it to every harness in the org.

    * `resolve_for_harness/1` — proxy hot path. Given a `harness_id`,
      returns the attached Anthropic key (if any). The proxy falls
      back to the env system key when no row is returned.

  System keys live in env, not here. Every row in this table is a
  customer-provided customer-key credential.
  """

  import Ecto.Query

  alias GBrain.Inference.Anthropic.{Key, HarnessKey}
  alias GBrain.Accounts.User
  alias GBrain.Harnesses.Harness
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  @models_url "https://api.anthropic.com/v1/models"
  @provider "anthropic"

  @doc """
  Insert a new Anthropic customer key for the user's org, soft-deleting any
  prior active row, then auto-attaching it to every harness in the org.

  V1 enforces one active key per org via the `set_customer_key` flow's
  soft-delete step (not via a DB constraint), so V2 multi-key UI is
  unblocked when we get there.

  Validates against `https://api.anthropic.com/v1/models` before
  persisting — a bad key fails fast rather than landing in the DB and
  surfacing as a 401 on the next chat call.

  Options:

    * `:validator` — 2-arity fun `(provider, raw_key) -> :ok | {:error, reason}`.
      Defaults to a real HTTP roundtrip via Req. Tests pass a stub.
  """
  @spec set_customer_key(User.t(), String.t(), keyword()) ::
          {:ok, Key.t()}
          | {:error, :invalid_key | :empty_key | :no_org | term()}
  def set_customer_key(%User{} = user, raw_key, opts \\ []) when is_binary(raw_key) do
    validator = Keyword.get(opts, :validator, &validate_key/1)

    cond do
      String.trim(raw_key) == "" ->
        {:error, :empty_key}

      true ->
        with :ok <- validator.(raw_key),
             {:ok, org} <- payor_org(user) do
          insert_rotate_attach(user, org, raw_key)
        end
    end
  end

  defp payor_org(%User{id: user_id}) do
    case Repo.get_by(Org, payor_user_id: user_id) do
      %Org{} = org -> {:ok, org}
      nil -> {:error, :no_org}
    end
  end

  defp insert_rotate_attach(%User{id: user_id} = user, %Org{id: org_id}, raw_key) do
    Repo.transaction(fn ->
      # 1. Soft-delete any active Anthropic key in this org.
      stale_ids =
        from(k in Key,
          where: k.owner_org_id == ^org_id,
          where: is_nil(k.deleted_at),
          select: k.id
        )
        |> Repo.all()

      from(k in Key, where: k.id in ^stale_ids)
      |> Repo.update_all(set: [deleted_at: DateTime.utc_now()])

      # 2. Detach the soft-deleted keys from every harness — junction
      #    rows would otherwise reference soft-deleted keys, and the
      #    resolve query already filters those out, but cleaning up
      #    keeps state coherent.
      if stale_ids != [] do
        from(ha in HarnessKey, where: ha.anthropic_key_id in ^stale_ids)
        |> Repo.delete_all()
      end

      # 3. Insert the new key.
      attrs = %{
        encrypted_key: raw_key,
        owner_org_id: org_id,
        added_by_user_id: user_id,
        key_hint: key_hint(raw_key),
        key_hash: :crypto.hash(:sha256, raw_key),
        label: customer_label(user)
      }

      key =
        case %Key{} |> Key.changeset(attrs) |> Repo.insert() do
          {:ok, k} -> k
          {:error, cs} -> Repo.rollback(cs)
        end

      # 4. Auto-attach to every harness in the org.
      harness_ids =
        from(h in Harness, where: h.org_id == ^org_id, select: h.id)
        |> Repo.all()

      now = DateTime.utc_now()

      rows =
        Enum.map(harness_ids, fn hid ->
          %{
            harness_id: hid,
            anthropic_key_id: key.id,
            attached_by_user_id: user_id,
            attached_at: now
          }
        end)

      if rows != [] do
        Repo.insert_all(HarnessKey, rows)
      end

      key
    end)
  end

  @doc """
  Resolve the Anthropic key attached to the harness, if any. Returns
  `nil` when no customer key is attached; the proxy falls back to the
  env system key in that case.
  """
  @spec resolve_for_harness(integer()) :: Key.t() | nil
  def resolve_for_harness(harness_id) when is_integer(harness_id) do
    from(k in Key,
      join: ha in HarnessKey,
      on: ha.anthropic_key_id == k.id,
      where: ha.harness_id == ^harness_id,
      where: is_nil(k.deleted_at),
      limit: 1
    )
    |> Repo.one()
  end

  @doc """
  Active customer keys owned by `user`'s org, most recently saved first.
  Used by the account page to render the user's customer-key status.
  """
  @spec list_active_for_user(User.t()) :: [Key.t()]
  def list_active_for_user(%User{id: user_id}) do
    from(k in Key,
      join: o in Org,
      on: o.id == k.owner_org_id,
      where: o.payor_user_id == ^user_id,
      where: is_nil(k.deleted_at),
      order_by: [desc: k.inserted_at]
    )
    |> Repo.all()
  end

  @doc """
  Active customer keys owned by an org.
  """
  @spec list_active_for_org(Org.t() | integer()) :: [Key.t()]
  def list_active_for_org(%Org{id: id}), do: list_active_for_org(id)

  def list_active_for_org(org_id) when is_integer(org_id) do
    from(k in Key,
      where: k.owner_org_id == ^org_id,
      where: is_nil(k.deleted_at),
      order_by: [desc: k.inserted_at]
    )
    |> Repo.all()
  end

  @doc """
  Count of active Anthropic customer keys across all orgs. Used by the
  admin ticker.
  """
  @spec count_active() :: non_neg_integer()
  def count_active do
    from(k in Key, where: is_nil(k.deleted_at))
    |> Repo.aggregate(:count, :id)
  end

  @doc """
  Soft-delete a key and remove every harness attachment that referenced
  it. After this call, those harnesses fall back to the env system key
  on their next inference call.
  """
  @spec soft_delete(Key.t()) :: {:ok, Key.t()} | {:error, term()}
  def soft_delete(%Key{} = key) do
    Repo.transaction(fn ->
      from(ha in HarnessKey, where: ha.anthropic_key_id == ^key.id)
      |> Repo.delete_all()

      case key |> Key.soft_delete_changeset() |> Repo.update() do
        {:ok, updated} -> updated
        {:error, cs} -> Repo.rollback(cs)
      end
    end)
  end

  @doc """
  Auto-attach the active Anthropic key (if any) to a newly-created
  harness in the org. Idempotent — re-running won't insert duplicates
  thanks to the harness_id PK.

  Always returns `:ok` — a failed attach is logged but doesn't bubble,
  so a hiccup here can't sink harness creation. The harness boots on
  the system key in that case; a subsequent `attach_to_harness/1` call
  recovers cleanly.
  """
  @spec attach_to_harness(Harness.t()) :: :ok
  def attach_to_harness(%Harness{id: harness_id, org_id: org_id}) do
    case Repo.one(
           from(k in Key,
             where: k.owner_org_id == ^org_id,
             where: is_nil(k.deleted_at),
             limit: 1
           )
         ) do
      nil ->
        :ok

      %Key{id: key_id, added_by_user_id: added_by} ->
        attrs = %{
          harness_id: harness_id,
          anthropic_key_id: key_id,
          attached_by_user_id: added_by,
          attached_at: DateTime.utc_now()
        }

        case %HarnessKey{}
             |> HarnessKey.changeset(attrs)
             |> Repo.insert(on_conflict: :nothing) do
          {:ok, _} ->
            :ok

          {:error, changeset} ->
            require Logger

            Logger.error(
              "[inference.anthropic] auto-attach failed for harness=#{harness_id} " <>
                "key=#{key_id}: #{inspect(changeset.errors)} — harness will run on " <>
                "the system key until manually re-attached"
            )

            :ok
        end
    end
  end

  @doc """
  Whether the harness currently has a customer Anthropic key attached.
  """
  @spec attached?(integer()) :: boolean()
  def attached?(harness_id) when is_integer(harness_id) do
    not is_nil(resolve_for_harness(harness_id))
  end

  # ── Internals ────────────────────────────────────────────────────

  defp key_hint(raw_key) when is_binary(raw_key) do
    "…" <> String.slice(raw_key, -4, 4)
  end

  defp customer_label(%User{email: email}) when is_binary(email),
    do: "#{email |> String.split("@") |> List.first()} · #{@provider}"

  defp customer_label(_), do: "customer · #{@provider}"

  # Real validator: round-trip the key against Anthropic's /v1/models
  # endpoint. Cheap GET, no side effects, no token cost on the
  # customer's account.
  defp validate_key(raw_key) do
    Req.get(@models_url,
      headers: [
        {"x-api-key", raw_key},
        {"anthropic-version", "2023-06-01"}
      ],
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
