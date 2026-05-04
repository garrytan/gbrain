defmodule GBrain.Waitlist do
  @moduledoc """
  The pre-launch (and future capacity-throttle) gate's data layer.

  Each signed-in user has at most one `Waitlist.Entry`. The OAuth
  callback creates a `:pending` entry on first sign-in. Admin moves
  it to `:approved`. The waitlist gate (`GBrainWeb.Gates.Waitlist`)
  consults `approved?/1` to decide whether to let a request through
  the `:gated` pipeline.

  Idempotent everywhere — re-OAuthing doesn't duplicate entries;
  re-approving an approved entry is a no-op.
  """

  import Ecto.Query

  alias GBrain.Accounts.User
  alias GBrain.Repo
  alias GBrain.Waitlist.Entry

  @doc """
  Find-or-create the waitlist entry for a user. The first call inserts
  a `:pending` entry with the given source. Subsequent calls return
  whatever entry exists (status preserved).

  ## Required option

    * `:source` — `:post_signin` (OAuth callback) or
      `:provision_throttle` (post-launch capacity case).
  """
  @spec create_entry(User.t(), keyword()) :: {:ok, Entry.t()}
  def create_entry(%User{} = user, opts) do
    source = Keyword.fetch!(opts, :source)

    case get_entry(user) do
      nil ->
        %{user_id: user.id, source: source}
        |> Entry.insert_changeset()
        |> Repo.insert()

      %Entry{} = existing ->
        {:ok, existing}
    end
  end

  @doc """
  Move an entry to `:approved`, recording who did it and when.
  Idempotent — calling on an already-approved entry refreshes the
  approver and timestamp.

  Accepts the approver as either `by:` (a `User` struct) or
  `by_id:` (a user id). The id form lets callers avoid preloading
  the inviter when they already have the FK.
  """
  @spec approve(Entry.t(), keyword()) :: {:ok, Entry.t()} | {:error, Ecto.Changeset.t()}
  def approve(%Entry{} = entry, opts) do
    by_id =
      case Keyword.fetch(opts, :by) do
        {:ok, %User{id: id}} -> id
        {:ok, id} when is_integer(id) -> id
        :error -> Keyword.fetch!(opts, :by_id)
      end

    entry
    |> Entry.approve_changeset(%{approved_by_id: by_id})
    |> Repo.update()
  end

  @doc "The entry for a user, or `nil` if none."
  @spec get_entry(User.t() | nil) :: Entry.t() | nil
  def get_entry(nil), do: nil

  def get_entry(%User{id: user_id}) do
    Repo.one(from e in Entry, where: e.user_id == ^user_id)
  end

  @doc """
  Whether this user is approved for gated surfaces. The gate plug
  calls this on every request through the `:gated` pipeline.

  Anonymous users (`nil`) are never approved.
  """
  @spec approved?(User.t() | nil) :: boolean()
  def approved?(nil), do: false

  def approved?(%User{} = user) do
    case get_entry(user) do
      %Entry{status: :approved} -> true
      _ -> false
    end
  end

  @doc """
  Ensure the user has a waitlist entry, applying any auto-approve
  policy. Used by:

    * the OAuth callback on every sign-in
    * `/waitlist/status` self-heal when the entry is missing

  Behavior:

    * Entry missing → created as `:post_signin`
    * Entry already `:approved` → returned as-is
    * Email matches `:waitlist_auto_approve` patterns → entry approved
      with `approved_by_id: nil` (system-approved sentinel)
    * Otherwise → returned `:pending`

  Idempotent across calls.
  """
  @spec ensure_entry(User.t()) :: {:ok, Entry.t()} | {:error, Ecto.Changeset.t()}
  def ensure_entry(%User{} = user) do
    with {:ok, entry} <- create_entry(user, source: :post_signin) do
      cond do
        entry.status == :approved ->
          {:ok, entry}

        auto_approve_match?(user.email) ->
          approve(entry, by_id: nil)

        true ->
          {:ok, entry}
      end
    end
  end

  @doc """
  Whether an email matches one of the configured auto-approve
  patterns for the current target. Patterns:

    * `*@<domain>` — any address at that domain
    * `<exact@email>` — exact match

  Comparison is case-insensitive.
  """
  @spec auto_approve_match?(String.t() | nil) :: boolean()
  def auto_approve_match?(nil), do: false

  def auto_approve_match?(email) when is_binary(email) do
    patterns = Application.get_env(:gbrain, :waitlist_auto_approve, [])
    email_lower = String.downcase(email)
    Enum.any?(patterns, &pattern_match?(&1, email_lower))
  end

  defp pattern_match?("*@" <> domain, email) do
    String.ends_with?(email, "@" <> String.downcase(domain))
  end

  defp pattern_match?(exact, email) when is_binary(exact) do
    String.downcase(exact) == email
  end

  @doc """
  Approve an invitee — they're vouched for by virtue of being invited
  by an existing org admin/member, so they bypass the waitlist queue.

  Idempotent and self-healing:

    * No entry → create one as :post_signin and approve it
    * :pending entry → approve it
    * :approved entry → no-op

  Pass `by:` as a `User` struct or `by_id:` as a user id (avoids the
  caller having to preload an inviter association).
  """
  @spec approve_invitee(User.t(), keyword()) ::
          {:ok, Entry.t()} | {:error, Ecto.Changeset.t()}
  def approve_invitee(%User{} = user, opts) do
    by_id =
      case Keyword.fetch(opts, :by) do
        {:ok, %User{id: id}} -> id
        {:ok, id} when is_integer(id) -> id
        :error -> Keyword.get(opts, :by_id)
      end

    case get_entry(user) do
      %Entry{status: :approved} = entry ->
        {:ok, entry}

      %Entry{} = entry ->
        approve(entry, by_id: by_id)

      nil ->
        with {:ok, entry} <- create_entry(user, source: :post_signin) do
          approve(entry, by_id: by_id)
        end
    end
  end

  @doc """
  Mark an entry as notified (e.g., the "you're in" email sent).
  Used by the approval-notification worker once it ships.
  """
  @spec mark_notified(Entry.t()) :: {:ok, Entry.t()} | {:error, Ecto.Changeset.t()}
  def mark_notified(%Entry{} = entry) do
    entry
    |> Ecto.Changeset.cast(%{notified_at: DateTime.utc_now()}, [:notified_at])
    |> Repo.update()
  end

  @doc """
  All entries with the given status, oldest first. Used by the admin
  list view (when it ships) and ad-hoc admin console queries.
  """
  @spec list_by_status(atom()) :: [Entry.t()]
  def list_by_status(status) when status in [:pending, :approved, :declined] do
    Repo.all(from e in Entry, where: e.status == ^status, order_by: [asc: e.inserted_at])
  end
end
