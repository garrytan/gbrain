defmodule GBrainWeb.Workspace.BrainAccess do
  @moduledoc """
  Auth gate every brain-scoped LiveView (`/workspace/brains/:id/*`)
  runs on mount. One place that decides "can this user see this
  brain?" so the chat page, skills page, and any future brain pages
  can't drift on what counts as access.

  V1 rule: a user can see a brain iff they're a member of the brain's
  org. There's no per-brain ACL — that lands when a customer asks for
  it. The function name is "access" rather than "auth" so it's clearly
  the read+chat gate, not a write/admin gate.
  """

  alias GBrain.{Brains, Orgs}

  @type access_result ::
          {:ok, GBrain.Brains.Brain.t(), GBrain.Orgs.Org.t()}
          | {:redirect, String.t(), String.t()}

  @doc """
  Resolve a brain by its URL-string id and confirm `user` may view it.

  Returns:
    * `{:ok, brain, org}` — happy path. Brain has not yet been runtime-
      preloaded; caller usually follows up with `Brains.with_runtime/1`.
    * `{:redirect, path, message}` — caller should `put_flash` + redirect.

  Each failure mode picks its own redirect target so the user lands
  somewhere sensible: anonymous → home, missing/forbidden brain →
  workspace.
  """
  @spec authorize(map() | nil, String.t()) :: access_result()
  def authorize(nil, _brain_id), do: {:redirect, "/", "Sign in to view this brain."}

  def authorize(user, brain_id) when is_binary(brain_id) do
    with {:ok, brain} <- fetch_brain(brain_id),
         {:ok, org} <- fetch_member_org(brain, user) do
      {:ok, brain, org}
    end
  end

  defp fetch_brain(brain_id) do
    with {id, ""} <- Integer.parse(brain_id),
         %Brains.Brain{} = brain <- Brains.get(id) do
      {:ok, brain}
    else
      _ -> {:redirect, "/workspace", "Brain not found."}
    end
  end

  defp fetch_member_org(%Brains.Brain{org_id: org_id}, user) do
    case Orgs.get(org_id) do
      %Orgs.Org{} = org ->
        if Orgs.member?(org, user),
          do: {:ok, org},
          else: {:redirect, "/workspace", "You don't have access to that brain."}

      _ ->
        {:redirect, "/workspace", "You don't have access to that brain."}
    end
  end
end
