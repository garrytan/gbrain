class AddTokenAndEmailToNewsroomInvitations < ActiveRecord::Migration[8.1]
  def change
    add_column :newsroom_invitations, :token, :string, null: false
    add_index :newsroom_invitations, :token, unique: true
    add_column :newsroom_invitations, :email, :string
  end
end
