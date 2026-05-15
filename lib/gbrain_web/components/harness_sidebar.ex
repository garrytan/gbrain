defmodule GBrainWeb.Workspace.HarnessSidebar.Components do
  @moduledoc """
  Harness-specific wrapper around `SubjectSidebar.Components`.
  Builds the agent's nav config (Chat / Notes / Schedule / Settings)
  and passes through to the shared shell. The visual + a11y +
  mobile-menu machinery lives in `SubjectSidebar`.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  alias GBrainWeb.Workspace.SubjectSidebar.Components, as: SubjectSidebar

  attr :user, :map, required: true
  attr :harness, :map, required: true
  attr :status, :atom, required: true

  attr :section, :atom,
    required: true,
    doc:
      "current page — :chat | :lately | :people | :records | :timeline | :search | :notes | :schedule | :settings"

  def sidebar(assigns) do
    assigns = assign(assigns, :nav, nav_for(assigns))

    ~H"""
    <SubjectSidebar.sidebar
      user={@user}
      subject={@harness}
      back_path={~p"/workspace"}
      back_title="Back to all agents"
      status={@status}
      section={@section}
      nav={@nav}
      menu_id_prefix="brain"
    />
    """
  end

  attr :user, :map, required: true
  attr :harness, :map, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true

  def mobile_brain_topbar(assigns) do
    assigns = assign(assigns, :nav, nav_for(assigns))

    ~H"""
    <SubjectSidebar.mobile_topbar
      user={@user}
      subject={@harness}
      back_path={~p"/workspace"}
      back_title="Back to all agents"
      status={@status}
      section={@section}
      nav={@nav}
      menu_id_prefix="brain"
      menu_aria_label="Agent navigation"
    />
    """
  end

  defp nav_for(%{harness: harness, user: user}) do
    base = [
      %{section: :chat, label: "Chat", navigate: ~p"/workspace/harnesses/#{harness.id}/chat"},
      %{
        section: :lately,
        label: "Lately",
        navigate: ~p"/workspace/harnesses/#{harness.id}/lately"
      },
      %{
        section: :people,
        label: "People",
        navigate: ~p"/workspace/harnesses/#{harness.id}/people"
      },
      %{
        section: :records,
        label: "Records",
        navigate: ~p"/workspace/harnesses/#{harness.id}/records"
      },
      %{
        section: :timeline,
        label: "Timeline",
        navigate: ~p"/workspace/harnesses/#{harness.id}/timeline"
      },
      %{
        section: :search,
        label: "Search",
        navigate: ~p"/workspace/harnesses/#{harness.id}/search"
      },
      %{section: :notes, label: "Files", navigate: ~p"/workspace/harnesses/#{harness.id}/notes"},
      %{
        section: :schedule,
        label: "Schedule",
        navigate: ~p"/workspace/harnesses/#{harness.id}/schedule"
      }
    ]

    if show_settings?(user, harness) do
      base ++
        [
          %{
            section: :settings,
            label: "Settings",
            navigate: ~p"/workspace/harnesses/#{harness.id}/settings"
          }
        ]
    else
      base
    end
  end

  # Settings is admin-only because the only thing on the page right now
  # is the destruction Danger Zone. When member-safe settings land
  # (notification prefs, display options), this gate moves into the
  # Settings page itself and the link shows for everyone.
  defp show_settings?(user, %{org_id: org_id}) when not is_nil(user) do
    case GBrain.Orgs.get(org_id) do
      %GBrain.Orgs.Org{} = org -> GBrain.Orgs.admin?(org, user)
      _ -> false
    end
  end

  defp show_settings?(_, _), do: false
end
