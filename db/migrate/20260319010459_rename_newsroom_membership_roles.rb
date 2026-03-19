# frozen_string_literal: true

class RenameNewsroomMembershipRoles < ActiveRecord::Migration[8.1]
  def up
    execute "UPDATE newsroom_memberships SET role = 'admin' WHERE role = 'owner'"
    execute "UPDATE newsroom_memberships SET role = 'author' WHERE role = 'contributor'"
  end

  def down
    execute "UPDATE newsroom_memberships SET role = 'owner' WHERE role = 'admin'"
    execute "UPDATE newsroom_memberships SET role = 'contributor' WHERE role = 'author'"
  end
end
