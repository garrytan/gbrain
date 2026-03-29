class BookmarkFolderNotifier < ApplicationRecord
  # == Data Documentation ==
  # BookmarkFolderNotifier.
  #
  # == Key Columns ==
  # bookmark_folder_id: integer.
  # user_id: integer.

  belongs_to :bookmark_folder
  belongs_to :user
end
