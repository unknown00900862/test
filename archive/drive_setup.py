"""One-time Google Drive sign-in for the archive job.

Run on your PC:   python drive_setup.py
Your browser opens; sign in with the Google account whose Drive should hold the archive and allow
"See, edit, create and delete only the specific Google Drive files you use with this app".
The script then saves drive_token.json next to itself (keep it private, never commit it) and shows
the three values to paste into the GitHub repository's Actions secrets.
The app can only see files IT created (the archive) - not the rest of your Drive.
"""
import http.server
import json
import secrets
import threading
import urllib.parse
import urllib.request
import webbrowser

PORT = 8765
REDIRECT = "http://localhost:%d/" % PORT
SCOPE = "https://www.googleapis.com/auth/drive.file"


def main():
    cid = input("Paste the OAuth Client ID: ").strip()
    csec = input("Paste the OAuth Client secret: ").strip()
    state = secrets.token_urlsafe(16)
    got = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            if q.get("state", [""])[0] == state and "code" in q:
                got["code"] = q["code"][0]
                msg = "Done - you can close this tab and go back to the window."
            else:
                msg = "Sign-in was not completed: " + q.get("error", ["unknown"])[0]
            self.send_response(200); self.send_header("Content-Type", "text/plain; charset=utf-8"); self.end_headers()
            self.wfile.write(msg.encode())

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("localhost", PORT), Handler)
    threading.Thread(target=srv.handle_request, daemon=True).start()
    url = "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode({
        "client_id": cid, "redirect_uri": REDIRECT, "response_type": "code", "scope": SCOPE,
        "access_type": "offline", "prompt": "consent", "state": state})
    print("\nOpening your browser to sign in to Google Drive...\nIf it doesn't open, visit:\n" + url + "\n")
    webbrowser.open(url)
    input("After you allowed access in the browser, press Enter here... ")
    if "code" not in got:
        raise SystemExit("No sign-in code received. Run the script again.")
    data = urllib.parse.urlencode({"code": got["code"], "client_id": cid, "client_secret": csec,
                                   "redirect_uri": REDIRECT, "grant_type": "authorization_code"}).encode()
    tok = json.load(urllib.request.urlopen("https://oauth2.googleapis.com/token", data))
    if "refresh_token" not in tok:
        raise SystemExit("Google returned no refresh token. Remove the app's access at myaccount.google.com/permissions and run again.")
    with open("drive_token.json", "w") as f:
        json.dump({"client_id": cid, "client_secret": csec, "refresh_token": tok["refresh_token"]}, f, indent=1)
    print("\nSaved drive_token.json. Add these GitHub Actions secrets (repo -> Settings -> Secrets and variables -> Actions):")
    print("  GDRIVE_CLIENT_ID      = the Client ID you pasted")
    print("  GDRIVE_CLIENT_SECRET  = the Client secret you pasted")
    print("  GDRIVE_REFRESH_TOKEN  = the 'refresh_token' value inside drive_token.json")


if __name__ == "__main__":
    main()
