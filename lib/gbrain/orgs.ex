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
  alias GBrain.Orgs.{Org, Membership, JoinRequest, InviteLink}
  alias GBrain.Accounts.User

  @invite_link_ttl_days 365
  @default_invite_link_label "Team Invitation Link"

  @doc "Suggested label for a new invite link when the admin doesn't pick one."
  def default_invite_link_label, do: @default_invite_link_label
  @request_ttl_days 30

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
  Whether this org is the Garry's List org — its `auto_join_domain`
  matches `config :gbrain, :garryslist, :org_domain`. Decides if a
  harness gets GL editing tools wired into its brain.

  Safe for `nil` org and `nil`/blank `auto_join_domain` (public-email
  orgs leave it NULL) — both return false, never raise.
  """
  @spec garryslist_org?(Org.t() | nil) :: boolean()
  def garryslist_org?(%Org{auto_join_domain: d}) when is_binary(d) and d != "" do
    d == Application.get_env(:gbrain, :garryslist, [])[:org_domain]
  end

  def garryslist_org?(_), do: false

  @doc "Whether the org is being torn down — `deleting_at` is set."
  @spec deleting?(Org.t()) :: boolean()
  def deleting?(%Org{deleting_at: nil}), do: false
  def deleting?(%Org{deleting_at: %DateTime{}}), do: true

  # ── PubSub ──────────────────────────────────────────────────────

  @pubsub GBrain.PubSub

  @doc "Topic for an org's lifecycle events."
  @spec topic(Org.t() | integer()) :: String.t()
  def topic(%Org{id: id}), do: topic(id)
  def topic(id) when is_integer(id), do: "org:#{id}"

  @doc """
  Subscribe to an org's lifecycle event stream. Receives messages of
  shape `{:org_event, type, payload}` where:

    * `{:org_event, :status, :deleting}` — delete cascade initiated
    * `{:org_event, :status, :deleted}` — org row gone
  """
  @spec subscribe(Org.t() | integer()) :: :ok | {:error, term()}
  def subscribe(org_or_id) do
    Phoenix.PubSub.subscribe(@pubsub, topic(org_or_id))
  end

  @doc "Broadcast a status event on the org's topic."
  def broadcast_status(%Org{} = org, status) when is_atom(status) do
    Phoenix.PubSub.broadcast(@pubsub, topic(org), {:org_event, :status, status})
    :ok
  end

  def broadcast_status(id, status) when is_integer(id) and is_atom(status) do
    Phoenix.PubSub.broadcast(@pubsub, topic(id), {:org_event, :status, status})
    :ok
  end

  # ── Deletion ────────────────────────────────────────────────────

  @doc """
  Mark an org as deleting (sets `deleting_at`) and broadcast the
  status flip. Idempotent — already-marked orgs return `{:ok, org}`
  unchanged. The orchestration that drives the cascade (per-brain
  delete fan-out, org-worker enqueue) lives on
  `Workers.DeleteOrg.enqueue/2` so this context doesn't reference the
  worker module — that back-edge would put `Orgs` and
  `Workers.DeleteOrg` in a compile-time cycle (same pattern we
  already broke on the harness side).
  """
  @spec mark_deleting(Org.t()) :: {:ok, Org.t()} | {:error, Ecto.Changeset.t()}
  def mark_deleting(%Org{deleting_at: nil} = org) do
    case org |> Org.deleting_changeset() |> Repo.update() do
      {:ok, marked} ->
        broadcast_status(marked, :deleting)
        {:ok, marked}

      err ->
        err
    end
  end

  def mark_deleting(%Org{} = already_marked), do: {:ok, already_marked}

  @doc """
  Delete an org row + everything that hangs off it (memberships,
  invite links, join requests cascade via FK on_delete: :delete_all).

  Refuses if any brains still belong to the org — the caller must
  destroy those first. The Workers.DeleteOrg worker enforces this by
  snoozing until brains are gone.
  """
  @spec delete(Org.t()) :: :ok | {:error, :brains_remaining | term()}
  def delete(%Org{} = org) do
    case GBrain.Harnesses.list_for_org(org) do
      [] ->
        case Repo.delete(org) do
          {:ok, _} ->
            broadcast_status(org, :deleted)
            :ok

          {:error, _} = err ->
            err
        end

      _ ->
        {:error, :brains_remaining}
    end
  end

  @doc """
  Update an org's editable fields (name, auto_join_domain, payor_user_id).
  Authorization is the caller's responsibility — this is a plain
  Ecto update. Settings UI gates on `admin?/2`.
  """
  @spec update(Org.t(), map()) :: {:ok, Org.t()} | {:error, Ecto.Changeset.t()}
  def update(%Org{} = org, attrs) do
    org
    |> Org.update_changeset(attrs)
    |> Repo.update()
  end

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

  @doc """
  Returns the user's email domain *if* it's a likely-work address —
  not on the public-provider allowlist (gmail, outlook, etc.). Returns
  nil for personal addresses. Used by the invite-link wizard to
  pre-select an "auto-approve @{domain}" default.
  """
  @spec work_email_domain(User.t() | String.t() | nil) :: String.t() | nil
  def work_email_domain(%User{email: email}), do: email_domain(email)
  def work_email_domain(email) when is_binary(email), do: email_domain(email)
  def work_email_domain(_), do: nil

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

  @doc """
  Find a user's membership by user + org_id. Returns the membership with org
  preloaded in the same shape as `list_for_user/1` items, or `nil` if the user
  isn't a member of that org (or the org doesn't exist).

  Tolerates string `org_id` so it can be called directly with a session value
  or a path param.
  """
  @spec get_membership(User.t(), integer() | String.t()) ::
          %{org: Org.t(), role: atom()} | nil
  def get_membership(%User{id: user_id}, org_id) do
    with {:ok, id} <- coerce_id(org_id) do
      from(m in Membership,
        where: m.user_id == ^user_id and m.org_id == ^id,
        join: o in assoc(m, :org),
        select: %{org: o, role: m.role}
      )
      |> Repo.one()
    else
      :error -> nil
    end
  end

  defp coerce_id(id) when is_integer(id), do: {:ok, id}

  defp coerce_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {int, ""} -> {:ok, int}
      _ -> :error
    end
  end

  defp coerce_id(_), do: :error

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

  # ── Invite links & join requests ────────────────────────────────
  #
  # Authorization model — read this before adding new functions:
  #
  # Every mutating function in this section takes the *acting user* and
  # verifies they're an admin of the relevant org BEFORE doing anything.
  # The web layer (LV, controllers) also checks, but the enforcement
  # that matters lives here. Defense in depth — never skip the context
  # check, even if the call site swears they checked.
  #
  # Read functions intentionally do NOT take an acting user; the caller
  # decides who's allowed to see what.

  @doc """
  Create a new invite link for an org. An admin can issue as many as
  they want; old links can be disabled (`disable_invite_link/2`)
  rather than deleted, so the audit trail stays intact.

  Optional `attrs`:
    * `:label` — short human-readable name to help admins tell links
      apart in a long list (e.g. "External agency Q2").

  TTL defaults to #{@invite_link_ttl_days} days from creation.

  Authorization: `admin` must be an admin of `org`.
  """
  @spec create_invite_link(Org.t(), User.t(), map()) ::
          {:ok, InviteLink.t()} | {:error, :unauthorized | Ecto.Changeset.t()}
  def create_invite_link(%Org{} = org, %User{} = admin, attrs \\ %{}) do
    with :ok <- ensure_admin(org, admin) do
      attrs
      |> normalize_attrs()
      |> Map.merge(%{
        "org_id" => org.id,
        "token" => generate_invite_token(),
        "created_by_user_id" => admin.id,
        "expires_at" => ttl_from_now(@invite_link_ttl_days)
      })
      |> InviteLink.create_changeset()
      |> Repo.insert()
    end
  end

  @doc """
  Update the label on an existing invite link. Approval-mode changes
  (auto_approve_domain) are append-only — admins create a new link
  for those.

  Authorization: `admin` must be an admin of the link's org.
  """
  @spec update_invite_link(InviteLink.t(), User.t(), map()) ::
          {:ok, InviteLink.t()} | {:error, :unauthorized | Ecto.Changeset.t()}
  def update_invite_link(%InviteLink{} = link, %User{} = admin, attrs) do
    org = Repo.get!(Org, link.org_id)

    with :ok <- ensure_admin(org, admin) do
      link
      |> InviteLink.update_changeset(attrs)
      |> Repo.update()
    end
  end

  @doc """
  Disable a previously-created invite link. The row stays in the
  table for audit; lookups by token return nil once `disabled_at` is
  set.

  Authorization: `admin` must be an admin of the link's org.
  """
  @spec disable_invite_link(InviteLink.t(), User.t()) ::
          {:ok, InviteLink.t()} | {:error, :unauthorized | :already_disabled | Ecto.Changeset.t()}
  def disable_invite_link(%InviteLink{disabled_at: %DateTime{}}, %User{}),
    do: {:error, :already_disabled}

  def disable_invite_link(%InviteLink{} = link, %User{} = admin) do
    org = Repo.get!(Org, link.org_id)

    with :ok <- ensure_admin(org, admin) do
      link
      |> InviteLink.disable_changeset(admin.id, DateTime.utc_now())
      |> Repo.update()
    end
  end

  @doc """
  Re-enable a disabled invite link. Clears `disabled_at` so the token
  starts admitting requests again. The previous `disabled_by_user_id`
  is left in place — the audit trail records that someone disabled it,
  even after a re-enable, so toggling on/off is fully traceable.

  Authorization: `admin` must be an admin of the link's org.
  """
  @spec enable_invite_link(InviteLink.t(), User.t()) ::
          {:ok, InviteLink.t()} | {:error, :unauthorized | :not_disabled | Ecto.Changeset.t()}
  def enable_invite_link(%InviteLink{disabled_at: nil}, %User{}),
    do: {:error, :not_disabled}

  def enable_invite_link(%InviteLink{} = link, %User{} = admin) do
    org = Repo.get!(Org, link.org_id)

    with :ok <- ensure_admin(org, admin) do
      link
      |> Ecto.Changeset.change(%{disabled_at: nil})
      |> Repo.update()
    end
  end

  @doc "List every invite link for an org, newest first. Includes disabled rows."
  @spec list_invite_links(Org.t()) :: [InviteLink.t()]
  def list_invite_links(%Org{id: org_id}) do
    from(l in InviteLink,
      where: l.org_id == ^org_id,
      order_by: [desc: l.inserted_at]
    )
    |> Repo.all()
  end

  @doc "List active (non-disabled, non-expired) invite links for an org, newest first."
  @spec list_active_invite_links(Org.t()) :: [InviteLink.t()]
  def list_active_invite_links(%Org{id: org_id}) do
    now = DateTime.utc_now()

    from(l in InviteLink,
      where: l.org_id == ^org_id,
      where: is_nil(l.disabled_at),
      where: is_nil(l.expires_at) or l.expires_at > ^now,
      order_by: [desc: l.inserted_at]
    )
    |> Repo.all()
  end

  @doc "Get an invite link by id, or nil."
  @spec get_invite_link(integer()) :: InviteLink.t() | nil
  def get_invite_link(id), do: Repo.get(InviteLink, id)

  @doc """
  Look up the invite link a token belongs to (org preloaded). Returns
  nil if the token is unknown, disabled, or past expiry. Callers that
  only want the org should pull `link.org` from the result.
  """
  @spec find_by_invite_token(String.t()) :: InviteLink.t() | nil
  def find_by_invite_token(token) when is_binary(token) and token != "" do
    now = DateTime.utc_now()

    from(l in InviteLink,
      where: l.token == ^token,
      where: is_nil(l.disabled_at),
      where: is_nil(l.expires_at) or l.expires_at > ^now,
      preload: [:org]
    )
    |> Repo.one()
  end

  def find_by_invite_token(_), do: nil

  defp normalize_attrs(attrs) when is_map(attrs) do
    attrs
    |> Map.new(fn {k, v} -> {to_string(k), v} end)
    |> Map.take(["label", "auto_approve_domain"])
  end

  @doc """
  Single entry point used by the invite-link flow. Branches on the
  link's `auto_approve_domain`:

    * link has a domain set AND the user's email matches it → adds the
      user as a member directly (`{:ok, :approved, membership}`)
    * otherwise → records a pending request for an admin to review
      (`{:ok, :pending, request}`)

  `{:already_member, _}` and `{:error, _}` come straight through from
  the underlying call.

  The link is required (not the org) so per-link settings stay close
  to the join decision. The link's `:org` association must be preloaded.
  """
  @spec join_via_invite(InviteLink.t(), User.t()) ::
          {:ok, :approved, Membership.t()}
          | {:ok, :pending, JoinRequest.t()}
          | {:already_member, Membership.t()}
          | {:error, Ecto.Changeset.t()}
  def join_via_invite(%InviteLink{} = link, %User{} = user) do
    %Org{} = org = link.org

    cond do
      not is_nil(membership(org, user)) ->
        {:already_member, membership(org, user)}

      domain_match?(link.auto_approve_domain, user.email) ->
        case add_member(org, user, :member) do
          {:ok, m} ->
            # Being invited (and matching the auto-approve domain) IS
            # the waitlist signal — invitees skip the queue. Inviter
            # is the link's creator. Best-effort: a waitlist failure
            # doesn't undo the legitimate org membership.
            _ = GBrain.Waitlist.approve_invitee(user, by_id: link.created_by_user_id)
            {:ok, :approved, m}

          {:error, _} = err ->
            err
        end

      true ->
        case request_join(org, user) do
          {:ok, request} -> {:ok, :pending, request}
          other -> other
        end
    end
  end

  defp domain_match?(nil, _email), do: false
  defp domain_match?(_domain, nil), do: false

  defp domain_match?(domain, email) when is_binary(domain) and is_binary(email) do
    case String.split(email, "@", parts: 2) do
      [_, user_domain] -> String.downcase(user_domain) == String.downcase(domain)
      _ -> false
    end
  end

  defp domain_match?(_, _), do: false

  @doc """
  Record a user's request to join an org.

    * `{:ok, request}` — fresh or renewed pending request
    * `{:already_member, membership}` — caller is already in the org

  Re-requesting after a previous denial creates a new row; the denied
  row stays as audit. An expired-but-still-pending row is renewed in
  place (we only enforce one *active* pending row per (org, user) pair).
  """
  @spec request_join(Org.t(), User.t()) ::
          {:ok, JoinRequest.t()}
          | {:already_member, Membership.t()}
          | {:error, Ecto.Changeset.t()}
  def request_join(%Org{} = org, %User{} = user) do
    case membership(org, user) do
      %Membership{} = m ->
        {:already_member, m}

      nil ->
        case Repo.get_by(JoinRequest, org_id: org.id, user_id: user.id, status: :pending) do
          %JoinRequest{} = pending ->
            pending
            |> JoinRequest.renew_changeset(ttl_from_now(@request_ttl_days))
            |> Repo.update()

          nil ->
            %{org_id: org.id, user_id: user.id, expires_at: ttl_from_now(@request_ttl_days)}
            |> JoinRequest.create_changeset()
            |> Repo.insert()
        end
    end
  end

  @doc "List pending, unexpired join requests for an org with the user preloaded."
  @spec list_pending_requests(Org.t()) :: [JoinRequest.t()]
  def list_pending_requests(%Org{id: org_id}) do
    now = DateTime.utc_now()

    from(r in JoinRequest,
      where: r.org_id == ^org_id and r.status == :pending,
      where: is_nil(r.expires_at) or r.expires_at > ^now,
      preload: [:user],
      order_by: [asc: r.inserted_at]
    )
    |> Repo.all()
  end

  @doc """
  Approve a pending request — atomically creates the membership and
  marks the request approved with the deciding admin and timestamp.

  Authorization: `admin` must be an admin of the request's org.
  """
  @spec approve_join_request(JoinRequest.t(), User.t()) ::
          {:ok, JoinRequest.t()} | {:error, :unauthorized | :not_pending | Ecto.Changeset.t()}
  def approve_join_request(%JoinRequest{status: :pending} = request, %User{} = admin) do
    org = Repo.get!(Org, request.org_id)

    with :ok <- ensure_admin(org, admin) do
      Repo.transaction(fn ->
        user = Repo.get!(User, request.user_id)

        with {:ok, _membership} <- add_member(org, user, :member),
             {:ok, decided} <-
               request
               |> JoinRequest.decide_changeset(:approved, admin.id, DateTime.utc_now())
               |> Repo.update() do
          # Approving a join request is the same vouching signal as
          # an auto-approve invite — the new member shouldn't sit on
          # the waitlist after an admin already cleared them.
          _ = GBrain.Waitlist.approve_invitee(user, by: admin)
          decided
        else
          {:error, reason} -> Repo.rollback(reason)
        end
      end)
    end
  end

  def approve_join_request(%JoinRequest{}, %User{}), do: {:error, :not_pending}

  @doc """
  Deny a pending request. Recorded for audit but creates no membership.

  Authorization: `admin` must be an admin of the request's org.
  """
  @spec deny_join_request(JoinRequest.t(), User.t()) ::
          {:ok, JoinRequest.t()} | {:error, :unauthorized | :not_pending | Ecto.Changeset.t()}
  def deny_join_request(%JoinRequest{status: :pending} = request, %User{} = admin) do
    org = Repo.get!(Org, request.org_id)

    with :ok <- ensure_admin(org, admin) do
      request
      |> JoinRequest.decide_changeset(:denied, admin.id, DateTime.utc_now())
      |> Repo.update()
    end
  end

  def deny_join_request(%JoinRequest{}, %User{}), do: {:error, :not_pending}

  @doc "Get a join request by id, or nil. Preloads :user."
  @spec get_join_request(integer()) :: JoinRequest.t() | nil
  def get_join_request(id) do
    JoinRequest
    |> Repo.get(id)
    |> case do
      nil -> nil
      r -> Repo.preload(r, :user)
    end
  end

  defp generate_invite_token do
    :crypto.strong_rand_bytes(24) |> Base.url_encode64(padding: false)
  end

  defp ttl_from_now(days) do
    DateTime.utc_now() |> DateTime.add(days * 24 * 3600, :second)
  end

  defp ensure_admin(%Org{} = org, %User{} = user) do
    if admin?(org, user), do: :ok, else: {:error, :unauthorized}
  end
end

# Quick reference — for human readers landing here from a stack trace:
#
#   Orgs.create_invite_link/3       admin issues a new link (with optional label)
#   Orgs.disable_invite_link/2      admin turns one off; the row stays for audit
#   Orgs.list_invite_links/1        every link, newest first (active + disabled)
#   Orgs.list_active_invite_links/1 only the live ones
#   Orgs.find_by_invite_token/1     resolve a URL token to an org (active+unexpired only)
