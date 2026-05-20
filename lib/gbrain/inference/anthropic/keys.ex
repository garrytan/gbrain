defmodule GBrain.Inference.Anthropic.Keys do
  @moduledoc """
  Anthropic key catalog operations — both customer keys (`custodian_org_id`
  set) and the single platform key row (`custodian_org_id IS NULL`).

  Main callers:

    * `set_customer_key/3` — wizard / account-page rotation. Soft-deletes
      the org's current active customer key, inserts a new one, and
      attaches it to every BYOK harness in the org.

    * `attach_for_plan/2` — provisioner. Inserts the right attachment
      row based on the harness's plan: customer key for BYOK (when the
      org has one), platform key for platform-billed plans, no row for
      BYOK without a customer key.

    * `resolve_attachment/1` — proxy hot path. Returns the attachment
      row for a harness with the key preloaded; the proxy branches on
      `Key.platform?/customer?`.

  See docs/plans/explicit-inference-attachments.md.
  """

  import Ecto.Query

  alias GBrain.Inference.Anthropic.{Key, HarnessKey}
  alias GBrain.Accounts.User
  alias GBrain.Harnesses.{Entitlement, Harness}
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  @models_url "https://api.anthropic.com/v1/models"
  @provider "anthropic"
  @byok_plan_id "bring-your-own-key"

  # ── Customer-key lifecycle ─────────────────────────────────────────

  @doc """
  Insert a customer Anthropic key for the user's org. Soft-deletes any
  prior active row, inserts the new key, and fans out a `:customer`
  attachment to every BYOK harness in the org.

  Options:

    * `:validator` — 1-arity `(raw_key -> :ok | {:error, reason})`.
      Defaults to a real HTTP round-trip via Req; tests pass a stub.
  """
  @spec set_customer_key(User.t(), String.t(), keyword()) ::
          {:ok, Key.t()} | {:error, :invalid_key | :empty_key | :no_org | term()}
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
      stale_ids = soft_delete_prior_keys(org_id)
      detach_stale_keys(stale_ids)

      key = insert_new_key(user, org_id, user_id, raw_key)

      # Fan out the new customer key to every BYOK harness in the org.
      # Platform-billed brains keep their existing :platform attachment
      # (which points at the platform key row) — adding a customer key
      # must NOT silently flip an Explorer brain to bill the customer.
      fan_out_to_byok_harnesses(org_id, key.id, user_id)

      key
    end)
  end

  defp soft_delete_prior_keys(org_id) do
    stale_ids =
      from(k in Key,
        where: k.custodian_org_id == ^org_id,
        where: is_nil(k.deleted_at),
        select: k.id
      )
      |> Repo.all()

    from(k in Key, where: k.id in ^stale_ids)
    |> Repo.update_all(set: [deleted_at: DateTime.utc_now()])

    stale_ids
  end

  defp detach_stale_keys([]), do: :ok

  defp detach_stale_keys(stale_ids) do
    from(ha in HarnessKey, where: ha.anthropic_key_id in ^stale_ids)
    |> Repo.delete_all()

    :ok
  end

  defp insert_new_key(user, org_id, user_id, raw_key) do
    attrs = %{
      encrypted_key: raw_key,
      custodian_org_id: org_id,
      added_by_user_id: user_id,
      key_hint: key_hint(raw_key),
      key_hash: :crypto.hash(:sha256, raw_key),
      label: customer_label(user)
    }

    case %Key{} |> Key.changeset(attrs) |> Repo.insert() do
      {:ok, k} -> k
      {:error, cs} -> Repo.rollback(cs)
    end
  end

  defp fan_out_to_byok_harnesses(org_id, key_id, user_id) do
    byok_harness_ids =
      from(h in Harness,
        join: e in Entitlement,
        on: e.harness_id == h.id,
        where: h.org_id == ^org_id,
        where: e.plan_id == @byok_plan_id,
        select: h.id
      )
      |> Repo.all()

    now = DateTime.utc_now()

    # Replace any prior attachment on each BYOK harness — could be a
    # stale :customer row pointing at the now-soft-deleted key, OR a
    # :platform row left by an earlier provisioning. Either way, the
    # customer's new key takes over.
    if byok_harness_ids != [] do
      from(ha in HarnessKey, where: ha.harness_id in ^byok_harness_ids)
      |> Repo.delete_all()
    end

    rows =
      Enum.map(byok_harness_ids, fn hid ->
        %{
          harness_id: hid,
          anthropic_key_id: key_id,
          attached_by_user_id: user_id,
          attached_at: now
        }
      end)

    if rows != [] do
      Repo.insert_all(HarnessKey, rows)
    end

    :ok
  end

  # ── Provisioning ───────────────────────────────────────────────────

  @doc """
  Insert the right attachment for `harness` given `plan`. Idempotent:
  if an attachment already exists for the harness, this is a no-op.

  Three cases per provider:

    * BYOK plan + org has a customer key → `:customer` attachment
      pointing at the customer key row.
    * BYOK plan + no customer key → no row inserted (workspace will
      redirect to `/setup-key`).
    * Platform-billed plan → `:platform` attachment pointing at the
      single platform key row (seeded by the migration).
  """
  @spec attach_for_plan(Harness.t(), map() | nil) :: :ok
  def attach_for_plan(%Harness{id: harness_id} = harness, plan) do
    cond do
      is_nil(plan) ->
        # Defensive: nil plan means the plan_id couldn't be resolved
        # (file missing, legacy entitlement, mis-named plan). Do NOT
        # fall through to platform — that's the inverse leak this
        # refactor exists to prevent. No attachment → proxy 402s the
        # next call until an operator fixes the plan_id.
        require Logger

        Logger.warning(
          "[inference] attach_for_plan got nil plan for harness=#{harness_id} — " <>
            "no attachment inserted. Check the harness's entitlement.plan_id."
        )

        :ok

      attachment_matches_plan?(harness_id, plan) ->
        # Idempotent: existing attachment already matches what plan
        # would produce.
        :ok

      true ->
        # Either no attachment yet OR the existing attachment is the
        # wrong shape for the new plan (Explorer → BYOK upgrade, etc).
        # Replace it. Critical for the safety property "BYOK plan
        # never has a :platform attachment."
        replace_attachment(harness, plan)
    end
  end

  # True when the existing attachment is already correct for `plan`.
  defp attachment_matches_plan?(harness_id, plan) do
    case Repo.one(
           from(ha in HarnessKey,
             where: ha.harness_id == ^harness_id,
             preload: [:anthropic_key]
           )
         ) do
      nil ->
        # No attachment. The only plan-consistent "no attachment"
        # state is BYOK + no customer key in org. Otherwise we need
        # to insert (return false).
        byok_plan?(plan) and is_nil(org_customer_key_for(harness_id))

      %HarnessKey{anthropic_key: %Key{} = key} ->
        cond do
          byok_plan?(plan) and Key.customer?(key) -> true
          not byok_plan?(plan) and Key.platform?(key) -> true
          true -> false
        end

      _ ->
        false
    end
  end

  defp org_customer_key_for(harness_id) do
    case Repo.one(from(h in Harness, where: h.id == ^harness_id, select: h.org_id)) do
      nil ->
        nil

      org_id ->
        Repo.one(
          from(k in Key,
            where: k.custodian_org_id == ^org_id,
            where: is_nil(k.deleted_at),
            limit: 1
          )
        )
    end
  end

  defp replace_attachment(%Harness{id: harness_id} = harness, plan) do
    Repo.transaction(fn ->
      from(ha in HarnessKey, where: ha.harness_id == ^harness_id) |> Repo.delete_all()

      cond do
        byok_plan?(plan) -> attach_org_customer_key(harness)
        true -> attach_platform(harness_id)
      end
    end)

    :ok
  end

  defp byok_plan?(%{inference: %{customer_key: true}}), do: true
  defp byok_plan?(_), do: false

  defp attach_org_customer_key(%Harness{id: harness_id, org_id: org_id}) do
    case Repo.one(
           from(k in Key,
             where: k.custodian_org_id == ^org_id,
             where: is_nil(k.deleted_at),
             limit: 1
           )
         ) do
      nil ->
        # BYOK harness in an org with no customer key — leave unattached.
        # The workspace's /setup-key wizard will insert the row once
        # the customer pastes a key.
        :ok

      %Key{id: key_id, added_by_user_id: added_by} ->
        insert_attachment(harness_id, key_id, added_by)
    end
  end

  @doc """
  Attach the harness to the single platform key row. Used by
  provisioning + backfill for platform-billed brains. Idempotent.
  """
  @spec attach_platform(integer()) :: :ok
  def attach_platform(harness_id) when is_integer(harness_id) do
    %Key{id: platform_key_id} = Key.platform()
    insert_attachment(harness_id, platform_key_id, nil)
  end

  defp insert_attachment(harness_id, key_id, added_by) do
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
          "[inference.anthropic] attach failed for harness=#{harness_id} " <>
            "key=#{key_id}: #{inspect(changeset.errors)}"
        )

        :ok
    end
  end

  # ── Reads ──────────────────────────────────────────────────────────

  @doc """
  Resolve the customer key attached to a harness, or `nil` for a
  platform attachment / no attachment. Used by code paths that need
  the customer-key struct specifically (billing attribution, key-hint
  rendering). Callers that need to know whether the harness is
  attached at all (platform counts) should use `resolve_attachment/1`.
  """
  @spec resolve_for_harness(integer()) :: Key.t() | nil
  def resolve_for_harness(harness_id) when is_integer(harness_id) do
    from(k in Key,
      join: ha in HarnessKey,
      on: ha.anthropic_key_id == k.id,
      where: ha.harness_id == ^harness_id,
      where: is_nil(k.deleted_at),
      where: not is_nil(k.custodian_org_id),
      limit: 1
    )
    |> Repo.one()
  end

  @doc """
  Resolve the full attachment row, with the key preloaded. Returns
  `nil` when no attachment exists.

    * `%HarnessKey{anthropic_key: %Key{} = key}` — use `Key.type/1` to
      branch.
    * `nil` — proxy refuses (no inference authorization).
  """
  @spec resolve_attachment(integer()) :: HarnessKey.t() | nil
  def resolve_attachment(harness_id) when is_integer(harness_id) do
    from(ha in HarnessKey,
      where: ha.harness_id == ^harness_id,
      preload: [:anthropic_key],
      limit: 1
    )
    |> Repo.one()
  end

  @doc """
  Active CUSTOMER keys for `user`'s org, newest first. Filters out
  the platform row (`custodian_org_id IS NULL`).
  """
  @spec list_active_for_user(User.t()) :: [Key.t()]
  def list_active_for_user(%User{id: user_id}) do
    from(k in Key.customers_query(),
      join: o in Org,
      on: o.id == k.custodian_org_id,
      where: o.payor_user_id == ^user_id,
      where: is_nil(k.deleted_at),
      order_by: [desc: k.inserted_at]
    )
    |> Repo.all()
  end

  @doc "Active CUSTOMER keys for an org, newest first."
  @spec list_active_for_org(Org.t() | integer()) :: [Key.t()]
  def list_active_for_org(%Org{id: id}), do: list_active_for_org(id)

  def list_active_for_org(org_id) when is_integer(org_id) do
    from(k in Key.customers_query(),
      where: k.custodian_org_id == ^org_id,
      where: is_nil(k.deleted_at),
      order_by: [desc: k.inserted_at]
    )
    |> Repo.all()
  end

  @doc """
  Count of active customer keys across all orgs. Excludes the platform
  row. Used by the admin ticker.
  """
  @spec count_active() :: non_neg_integer()
  def count_active do
    from(k in Key.customers_query(), where: is_nil(k.deleted_at))
    |> Repo.aggregate(:count, :id)
  end

  @doc """
  Soft-delete a customer key and remove every harness attachment that
  referenced it. The affected BYOK harnesses fall back to unattached
  (workspace redirects them to /setup-key).

  Refuses to soft-delete the platform row.
  """
  @spec soft_delete(Key.t()) :: {:ok, Key.t()} | {:error, term()}
  def soft_delete(%Key{custodian_org_id: nil}), do: {:error, :cannot_delete_platform_key}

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

  @doc "Whether the harness currently has a CUSTOMER key attached."
  @spec attached?(integer()) :: boolean()
  def attached?(harness_id) when is_integer(harness_id) do
    not is_nil(resolve_for_harness(harness_id))
  end

  # ── Internals ──────────────────────────────────────────────────────

  defp key_hint(raw_key) when is_binary(raw_key) do
    "…" <> String.slice(raw_key, -4, 4)
  end

  defp customer_label(%User{email: email}) when is_binary(email),
    do: "#{email |> String.split("@") |> List.first()} · #{@provider}"

  defp customer_label(_), do: "customer · #{@provider}"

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
