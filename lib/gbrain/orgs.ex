defmodule GBrain.Orgs do
  @moduledoc """
  Organizations: the billing + membership unit. Every brain belongs to
  one org. Every user belongs to zero or more orgs via memberships.

  An org has:
    * a `name` (display, can be edited)
    * a `payor_user_id` — the user whose Stripe customer is billed for
      this org's brain subscriptions; must reference a user who is also
      an admin in this org
    * memberships with role `:admin` (CRUD brains, manage members) or
      `:member` (use any brain — free-for-all V1)

  Orgs are addressed by integer primary key in URLs (`/orgs/42`). No
  slugs; the auto-create flow doesn't need to derive one.
  """

  import Ecto.Query
  alias GBrain.Repo
  alias GBrain.Orgs.{Org, Membership}
  alias GBrain.Accounts.User

  # ── Orgs ────────────────────────────────────────────────────────

  @doc """
  Create an org and make `creator_user` its first admin and payor.
  Wrapped in a transaction so an org always has at least one admin.
  """
  @spec create_with_owner(User.t(), map()) :: {:ok, Org.t()} | {:error, Ecto.Changeset.t()}
  def create_with_owner(%User{} = creator_user, attrs) do
    Repo.transaction(fn ->
      attrs = Map.put(attrs, "payor_user_id", creator_user.id)

      with {:ok, org} <- attrs |> Org.create_changeset() |> Repo.insert(),
           {:ok, _membership} <-
             %{org_id: org.id, user_id: creator_user.id, role: :admin}
             |> Membership.changeset()
             |> Repo.insert() do
        org
      else
        {:error, changeset} -> Repo.rollback(changeset)
      end
    end)
  end

  @spec get(integer()) :: Org.t() | nil
  def get(id), do: Repo.get(Org, id)

  @doc """
  Returns the user's first org, auto-creating one if they have none.
  Idempotent — safe to call lazily wherever an org is needed.

  Order of operations on an unmemberd user:
    1. **Domain auto-join.** If the user's email domain (e.g. `garryslist.org`)
       matches an existing org's `auto_join_domain`, add the user to that
       org as a member and return it. This is what makes "everyone at the
       company shares one workspace" work — the second person from a domain
       lands on the same workspace as the first.
    2. **Org creation.** Otherwise create a new org owned by this user.
       For non-public-domain emails, set `auto_join_domain` to the domain
       so the *next* person from that domain auto-joins. For public-email
       providers (gmail, outlook, etc.), leave `auto_join_domain` NULL so
       no one else accidentally joins.

  Name derivation:
    1. `user.name` from the auth provider
    2. Local part of `user.email`, capitalized
    3. Generic fallback ("Workspace")
  """
  @spec ensure_default_for(User.t()) :: {:ok, Org.t()} | {:error, Ecto.Changeset.t()}
  def ensure_default_for(%User{} = user) do
    case list_for_user(user) do
      [%{org: org} | _] ->
        {:ok, org}

      [] ->
        case auto_join_target(user.email) do
          {:join, %Org{} = existing} ->
            with {:ok, _membership} <- add_member(existing, user, :member) do
              {:ok, existing}
            end

          {:create, domain} ->
            attrs = %{"name" => derive_org_name(user)}
            attrs = if domain, do: Map.put(attrs, "auto_join_domain", domain), else: attrs

            case create_with_owner(user, attrs) do
              {:ok, org} ->
                {:ok, org}

              {:error, %Ecto.Changeset{errors: errors}} when is_binary(domain) ->
                # Race: a concurrent sign-up from the same domain just created
                # the org and won the unique constraint on auto_join_domain.
                # Look it up and join as a member.
                if Keyword.has_key?(errors, :auto_join_domain) do
                  case find_by_auto_join_domain(domain) do
                    %Org{} = winner ->
                      with {:ok, _membership} <- add_member(winner, user, :member) do
                        {:ok, winner}
                      end

                    nil ->
                      # Index says someone else has it but we can't read it back —
                      # surface the original error so the caller can decide.
                      {:error, %Ecto.Changeset{errors: errors}}
                  end
                else
                  {:error, %Ecto.Changeset{errors: errors}}
                end

              {:error, changeset} ->
                {:error, changeset}
            end
        end
    end
  end

  # Decide what to do with a brand-new sign-in. Returns:
  #   {:join, existing_org} — work email matches an org's auto_join_domain
  #   {:create, "domain"}   — work email but no existing org for that domain
  #   {:create, nil}        — public-email provider, give them a personal org
  defp auto_join_target(email) do
    case email_domain(email) do
      nil ->
        {:create, nil}

      domain ->
        case find_by_auto_join_domain(domain) do
          %Org{} = org -> {:join, org}
          nil -> {:create, domain}
        end
    end
  end

  @doc "Find the org (if any) configured to auto-join this email domain."
  @spec find_by_auto_join_domain(String.t()) :: Org.t() | nil
  def find_by_auto_join_domain(domain) when is_binary(domain) do
    Repo.get_by(Org, auto_join_domain: domain)
  end

  # Common free-email providers — sign-ins from these get a personal org
  # (no auto_join_domain), so two random gmail users don't share a workspace.
  # If a provider isn't on this list, we treat the domain as company-owned.
  # False negatives (an obscure free provider not listed) only mean that
  # provider's users get accidentally grouped — fixable by clearing the
  # org's auto_join_domain in IEx.
  @public_email_domains MapSet.new(~w(
    gmail.com googlemail.com
    outlook.com hotmail.com live.com msn.com
    yahoo.com ymail.com
    icloud.com me.com mac.com
    proton.me protonmail.com pm.me
    aol.com fastmail.com hey.com
    tutanota.com tuta.io
    duck.com qq.com 163.com
  ))

  defp email_domain(email) when is_binary(email) do
    case String.split(email, "@", parts: 2) do
      [_, dom] ->
        dom = String.downcase(dom)
        if MapSet.member?(@public_email_domains, dom), do: nil, else: dom

      _ ->
        nil
    end
  end

  defp email_domain(_), do: nil

  defp derive_org_name(%User{name: name}) when is_binary(name) do
    case String.trim(name) do
      "" -> derive_from_email(name) || "Workspace"
      good -> good
    end
  end

  defp derive_org_name(%User{email: email}) when is_binary(email) do
    derive_from_email(email) || "Workspace"
  end

  defp derive_org_name(_), do: "Workspace"

  defp derive_from_email(email) when is_binary(email) do
    case String.split(email, "@", parts: 2) do
      [local, _] -> capitalize_local(local)
      _ -> nil
    end
  end

  defp derive_from_email(_), do: nil

  defp capitalize_local(local) do
    case String.split(local, ~r/[._\-+]/, trim: true) do
      [] -> nil
      parts -> parts |> Enum.map(&String.capitalize/1) |> Enum.join(" ")
    end
  end

  @doc "List all orgs a user is a member of, with their role."
  @spec list_for_user(User.t()) :: [%{org: Org.t(), role: atom()}]
  def list_for_user(%User{id: user_id}) do
    from(m in Membership,
      where: m.user_id == ^user_id,
      join: o in assoc(m, :org),
      order_by: [asc: o.name],
      select: %{org: o, role: m.role}
    )
    |> Repo.all()
  end

  # ── Memberships ─────────────────────────────────────────────────

  @doc "Get a user's membership in an org, or nil if they're not a member."
  @spec membership(Org.t(), User.t()) :: Membership.t() | nil
  def membership(%Org{id: org_id}, %User{id: user_id}) do
    Repo.get_by(Membership, org_id: org_id, user_id: user_id)
  end

  @doc "Whether a user is an admin in an org."
  @spec admin?(Org.t(), User.t()) :: boolean()
  def admin?(%Org{} = org, %User{} = user) do
    case membership(org, user) do
      %Membership{role: :admin} -> true
      _ -> false
    end
  end

  @doc "Whether a user is a member (admin or member) of an org."
  @spec member?(Org.t(), User.t()) :: boolean()
  def member?(%Org{} = org, %User{} = user) do
    not is_nil(membership(org, user))
  end

  @doc "List all memberships in an org with the user preloaded."
  @spec list_members(Org.t()) :: [Membership.t()]
  def list_members(%Org{id: org_id}) do
    from(m in Membership,
      where: m.org_id == ^org_id,
      preload: [:user],
      order_by: [asc: m.role, asc: m.inserted_at]
    )
    |> Repo.all()
  end

  @doc """
  Add a user to an org with an optional role (default :member).
  Idempotent: returns the existing membership if there is one.
  """
  @spec add_member(Org.t(), User.t(), atom()) ::
          {:ok, Membership.t()} | {:error, Ecto.Changeset.t()}
  def add_member(%Org{} = org, %User{} = user, role \\ :member) do
    case membership(org, user) do
      %Membership{} = existing ->
        {:ok, existing}

      nil ->
        %{org_id: org.id, user_id: user.id, role: role}
        |> Membership.changeset()
        |> Repo.insert()
    end
  end

  @doc """
  Remove a user from an org. Refuses to remove the last admin or the
  payor (the caller must reassign payor first).
  """
  @spec remove_member(Org.t(), User.t()) :: :ok | {:error, atom()}
  def remove_member(%Org{} = org, %User{} = user) do
    cond do
      org.payor_user_id == user.id ->
        {:error, :cannot_remove_payor}

      admin?(org, user) and admin_count(org) <= 1 ->
        {:error, :cannot_remove_last_admin}

      true ->
        case membership(org, user) do
          nil ->
            {:error, :not_a_member}

          %Membership{} = m ->
            {:ok, _} = Repo.delete(m)
            :ok
        end
    end
  end

  @doc "Set a user's role in an org."
  @spec set_role(Org.t(), User.t(), atom()) ::
          {:ok, Membership.t()} | {:error, Ecto.Changeset.t() | atom()}
  def set_role(%Org{} = org, %User{} = user, role) when role in [:admin, :member] do
    cond do
      not member?(org, user) ->
        {:error, :not_a_member}

      role == :member and admin?(org, user) and admin_count(org) <= 1 ->
        {:error, :cannot_demote_last_admin}

      true ->
        membership(org, user)
        |> Membership.role_changeset(role)
        |> Repo.update()
    end
  end

  defp admin_count(%Org{id: org_id}) do
    from(m in Membership, where: m.org_id == ^org_id and m.role == :admin)
    |> Repo.aggregate(:count, :id)
  end
end
