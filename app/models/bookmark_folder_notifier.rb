class BookmarkFolderNotifier < ApplicationRecord
  belongs_to :bookmark_folder
  belongs_to :user
end
