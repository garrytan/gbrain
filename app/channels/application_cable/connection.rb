module ApplicationCable
  class Connection < ActionCable::Connection::Base
    identified_by :current_user

    def connect
      set_current_user || reject_unauthorized_connection
    end

    private
      def set_current_user
        if session = Session.find_by(id: cookies.signed[:session_id])
          user = session.user
          if user&.admin? && (impersonated_id = request.session[:impersonated_user_id])
            self.current_user = User.find_by(id: impersonated_id) || user
          else
            self.current_user = user
          end
        end
      end
  end
end
