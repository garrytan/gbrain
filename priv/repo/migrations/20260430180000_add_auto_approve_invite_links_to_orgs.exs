defmodule GBrain.Repo.Migrations.AddAutoApproveInviteLinksToOrgs do
  use Ecto.Migration

  @moduledoc """
  Adds a per-org "anyone with the link is auto-approved" toggle. When
  on, hitting an invite link adds the visitor as a member directly,
  skipping the join-request → admin-approval gate. Default off
  preserves existing behavior.
  """

  def change do
    alter table(:orgs) do
      add :auto_approve_invite_links, :boolean, null: false, default: false
    end
  end
end
