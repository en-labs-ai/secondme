"""Register, invitation and forgotten password through mailed links; the mail server settings; NTLM sign-in."""

import base64
import re
import socketserver
import threading
import time

import pytest

from conftest import ADMIN, API, data, login_headers

ANON = {"Authorization": ""}
SERVER = {"host": "mail.example.com", "port": 25, "sender_name": "SecondMe", "sender_email": "app@example.com",
          "username": "app@example.com", "password": "smtp-pass", "signup_domains": "example.com"}


@pytest.fixture
def inbox(client, monkeypatch):
    """A mail server is set up; mails land in this list instead of being sent."""
    container, mails = client.app.state.container, []
    monkeypatch.setattr(container.email, "public_url", "https://secondme.example.com")
    monkeypatch.setattr(container.email, "_send", lambda to, subject, text, button, url: mails.append((to, subject, url)))
    container.identity._mails.clear()
    client.cookies.clear()
    data(client.put(f"{API}/admin/email", json=SERVER))
    yield mails
    data(client.put(f"{API}/admin/email", json={"clear": True}))
    client.cookies.clear()


def _token(mails) -> str:
    for _ in range(100):  # the forgotten-password mail is sent in the background
        if mails:
            return re.fullmatch(r"https://secondme\.example\.com/#/set-password\?token=([\w.-]+)", mails[-1][2])[1]
        time.sleep(0.02)
    raise AssertionError("no mail")


def _post(client, path, **body):
    return client.post(f"{API}/auth/{path}", json=body, headers=ANON)


def test_register_through_a_mailed_link(client, inbox):
    assert data(client.get(f"{API}/auth/status"))["email"] == {"register": True, "reset": True, "domains": ["example.com"]}
    assert _post(client, "request-signup", email="x@other.com").status_code == 403
    assert _post(client, "request-signup", email="x@other.com,y@example.com").status_code == 400
    data(_post(client, "request-signup", email="Cora@example.com", name="Cora"))
    data(_post(client, "request-signup", email="cora@example.com", name="Cora"))  # again at once: no second mail
    assert [m[0] for m in inbox] == ["cora@example.com"]
    token = _token(inbox)
    assert client.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {token}"}).status_code == 401  # not a session
    assert _post(client, "set-password", token=token, password="short").status_code == 422
    user = data(_post(client, "set-password", token=token, password="cora-pass-1"))["user"]
    assert user["email"] == "cora@example.com" and user["is_admin"] is False
    login_headers(client, "cora@example.com", "cora-pass-1")
    assert _post(client, "set-password", token=token, password="cora-pass-2").status_code == 409


def test_a_failed_mail_is_never_reported_as_sent(client, inbox, monkeypatch):
    data(client.post(f"{API}/admin/users", json={"email": "erin@example.com", "password": "erin-pass-1"}))

    def refuse(*args):
        raise ValueError("The email server refused it")
    with monkeypatch.context() as broken:
        broken.setattr(client.app.state.container.email, "_send", refuse)
        for email in ("finn@example.com", "finn@example.com", "erin@example.com"):  # again at once; has an account
            assert _post(client, "request-signup", email=email).status_code == 400
    data(_post(client, "request-signup", email="finn@example.com"))
    assert [m[0] for m in inbox] == ["finn@example.com"]
    log = data(client.get(f"{API}/audit", params={"system": True, "action": "email_"}))["items"]
    assert [(e["action"], e["target"]) for e in log[:2]] == [("email_sent", "finn@example.com"), ("email_failed", "erin@example.com")]


def test_forgotten_password(client, inbox):
    data(client.post(f"{API}/admin/users", json={"email": "dave@example.com", "password": "dave-pass-1"}))
    old = login_headers(client, "dave@example.com", "dave-pass-1")
    data(_post(client, "forgot-password", email="nobody@example.com"))  # same answer, no mail
    time.sleep(0.1)
    assert not inbox
    data(_post(client, "forgot-password", email="dave@example.com"))
    token = _token(inbox)
    data(_post(client, "set-password", token=token, password="dave-pass-2"))
    assert client.get(f"{API}/auth/me", headers=old).status_code == 401  # other browsers are signed out
    assert _post(client, "login", email="dave@example.com", password="dave-pass-1").status_code == 401
    login_headers(client, "dave@example.com", "dave-pass-2")
    assert _post(client, "set-password", token=token, password="dave-pass-3").status_code == 400  # works once
    assert _post(client, "set-password", token=token[:-3] + "abc", password="dave-pass-3").status_code == 400


def test_changing_the_password_keeps_this_browser_signed_in(client, inbox):
    data(client.post(f"{API}/admin/users", json={"email": "fay@example.com", "password": "fay-pass-11"}))
    old = login_headers(client, "fay@example.com", "fay-pass-11")
    client.cookies.clear()
    changed = client.post(f"{API}/auth/password", json={"current": "fay-pass-11", "new": "fay-pass-22"}, headers=old)
    cookie = changed.cookies["secondme_session"]
    client.cookies.clear()
    assert client.get(f"{API}/auth/me", headers=old).status_code == 401
    assert client.get(f"{API}/auth/me", headers={**ANON, "Cookie": f"secondme_session={cookie}"}).status_code == 200


def test_invitation(client, inbox):
    assert data(client.post(f"{API}/admin/users", json={"email": "gus@partner.org", "is_admin": True}))["invited"] == "gus@partner.org"
    assert data(_post(client, "set-password", token=_token(inbox), password="gus-pass-11"))["user"]["is_admin"] is True


def test_admin_changes_the_email_of_an_account(client, inbox):
    made = data(client.post(f"{API}/admin/users", json={"email": "kim@example.com", "password": "kim-pass-11"}))
    headers = login_headers(client, "kim@example.com", "kim-pass-11")
    workspace = data(client.get(f"{API}/auth/me", headers=headers))["workspace"]["id"]
    data(_post(client, "forgot-password", email="kim@example.com"))
    token = _token(inbox)
    assert client.patch(f"{API}/admin/users/{made['id']}", json={"email": ADMIN["email"]}).status_code == 409
    assert client.patch(f"{API}/admin/users/{made['id']}", json={"email": "kim.new@example.com"}, headers=headers).status_code == 403
    data(client.patch(f"{API}/admin/users/{made['id']}", json={"email": "Kim.New@example.com", "name": "Kim"}))
    assert _post(client, "login", email="kim@example.com", password="kim-pass-11").status_code == 401
    me = data(client.get(f"{API}/auth/me", headers=login_headers(client, "kim.new@example.com", "kim-pass-11")))
    assert me["workspace"]["id"] == workspace and me["user"]["name"] == "Kim"  # same account, same data
    assert _post(client, "set-password", token=token, password="kim-pass-22").status_code == 400  # link to the old address


def test_settings_are_for_admins_and_hide_the_password(client, inbox):
    shown = data(client.get(f"{API}/admin/email"))
    assert shown["has_password"] is True and "smtp-pass" not in str(shown)
    email = client.app.state.container.email
    assert "smtp-pass" not in email._file.read_text()
    data(client.put(f"{API}/admin/email", json={**SERVER, "password": ""}))
    assert email.get()["has_password"]  # kept
    data(client.put(f"{API}/admin/email", json={**SERVER, "password": "", "host": "evil.example.net"}))
    assert not email.get()["has_password"]  # never sent to another server
    data(client.post(f"{API}/admin/users", json={"email": "hal@example.com", "password": "hal-pass-11"}))
    hal = login_headers(client, "hal@example.com", "hal-pass-11")
    assert client.get(f"{API}/admin/email", headers=hal).status_code == 403
    assert client.put(f"{API}/admin/email", json=SERVER, headers=hal).status_code == 403
    assert client.post(f"{API}/admin/email/test", json={"email": "a@b.co"}, headers=hal).status_code == 403


def test_nothing_is_offered_without_a_mail_server(client):
    assert data(client.get(f"{API}/auth/status"))["email"] == {"register": False, "reset": False, "domains": []}
    assert _post(client, "forgot-password", email=ADMIN["email"]).status_code == 400
    assert client.post(f"{API}/admin/users", json={"email": "ivy@example.com"}).status_code == 400


def test_sends_through_an_exchange_server_that_only_takes_ntlm(tmp_path, monkeypatch):
    import spnego

    from secondme.infrastructure.services.email_service import EmailService

    users = tmp_path / "users"
    users.write_text("EXAMPLE:app:smtp-pass\n")
    monkeypatch.setenv("NTLM_USER_FILE", str(users))
    received = []

    class Exchange(socketserver.StreamRequestHandler):
        def handle(self):
            say = lambda line: self.wfile.write(line.encode() + b"\r\n")  # noqa: E731
            say("220 exchange")
            signed_in = False
            while line := self.rfile.readline().decode().strip():
                word = line.split()[0].upper()
                if word == "EHLO":
                    say("250-exchange\r\n250 AUTH NTLM")
                elif word == "AUTH":
                    context = spnego.server(protocol="ntlm", options=spnego.NegotiateOptions.use_ntlm)
                    say("334 " + base64.b64encode(context.step(base64.b64decode(line.split()[2]))).decode())
                    try:
                        context.step(base64.b64decode(self.rfile.readline()))
                        signed_in = context.complete
                    except spnego.exceptions.SpnegoError:
                        pass
                    say("235 ok" if signed_in else "535 5.7.3 Authentication unsuccessful")
                elif word == "MAIL" and not signed_in:
                    say("530 5.7.57 Client was not authenticated")
                elif word == "DATA":
                    say("354 go")
                    body = b""
                    while (part := self.rfile.readline()) != b".\r\n":
                        body += part
                    received.append(body.decode())
                    say("250 ok")
                elif word == "QUIT":
                    say("221 bye")
                    return
                else:
                    say("250 ok")

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Exchange) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        email = EmailService(tmp_path, "https://secondme.example.com")
        values = {**SERVER, "host": "127.0.0.1", "port": server.server_address[1], "username": "EXAMPLE\\app", "signup_domains": []}
        email.save(values, "smtp-pass")
        email._send("me@example.com", "Hello", "Text", "Open", "https://secondme.example.com/#/x")
        assert "To: me@example.com" in received[0] and "From: SecondMe <app@example.com>" in received[0]
        email.save(values, "wrong")
        with pytest.raises(ValueError, match="refused the username or password"):
            email._send("me@example.com", "Hello", "Text", "", "")
        server.shutdown()


def test_a_self_signed_mail_server_works_after_trusting_its_certificate(tmp_path):
    import ssl
    from datetime import UTC, datetime, timedelta

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    from secondme.infrastructure.services.email_service import EmailService

    def certificate(file):
        key, name = ec.generate_private_key(ec.SECP256R1()), x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "EXCHANGE")])
        now = datetime.now(UTC)
        cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(days=1))
                .not_valid_after(now + timedelta(days=9))
                .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True).sign(key, hashes.SHA256()))
        file.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
                         + cert.public_bytes(serialization.Encoding.PEM))
        return cert.public_bytes(serialization.Encoding.PEM).decode()

    pem = certificate(tmp_path / "server.pem")
    commands = []

    class Exchange(socketserver.BaseRequestHandler):
        def handle(self):
            sock, tls = self.request, False
            sock.sendall(b"220 exchange\r\n")
            try:
                while line := sock.recv(65536).decode():
                    commands.append((tls, line.strip()))
                    word = line.split()[0].upper()
                    if word == "EHLO":
                        sock.sendall(b"250-exchange\r\n250 AUTH LOGIN\r\n" if tls else b"250-exchange\r\n250 STARTTLS\r\n")
                    elif word == "STARTTLS":
                        sock.sendall(b"220 go\r\n")
                        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                        context.load_cert_chain(tmp_path / "server.pem")
                        sock, tls = context.wrap_socket(sock, server_side=True), True
                    elif word == "AUTH":
                        sock.sendall(b"334 UGFzc3dvcmQ6\r\n")
                        assert base64.b64decode(sock.recv(1000)) == b"smtp-pass"
                        sock.sendall(b"235 ok\r\n")
                    elif word == "DATA":
                        sock.sendall(b"354 go\r\n")
                        while not sock.recv(65536).endswith(b"\r\n.\r\n"):
                            pass
                        sock.sendall(b"250 ok\r\n")
                    elif word == "QUIT":
                        sock.sendall(b"221 bye\r\n")
                        return
                    else:
                        sock.sendall(b"250 ok\r\n")
            except OSError:
                pass  # the client refused the certificate and hung up

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Exchange) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        email = EmailService(tmp_path, "https://secondme.example.com")
        values = {**SERVER, "host": "127.0.0.1", "port": server.server_address[1], "signup_domains": []}
        email.save(values, "")
        with pytest.raises(ValueError, match="Enter the password"):
            email._send("me@example.com", "Hello", "Text", "", "")
        email.save(values, "smtp-pass")
        with pytest.raises(ValueError, match="isn't trusted yet"):
            email._send("me@example.com", "Hello", "Text", "", "")
        assert not any(line.startswith("AUTH") for _, line in commands)
        shown = email._certificate()
        assert shown["pem"].strip() == pem.strip() and "EXCHANGE" in shown["subject"]
        email.trust(shown["pem"])
        email._send("me@example.com", "Hello", "Text", "", "")
        assert all(tls for tls, line in commands if line.startswith("AUTH"))
        email.save(values, "")  # saving again keeps the trust...
        email._send("me@example.com", "Hello", "Text", "", "")
        certificate(tmp_path / "server.pem")  # ...but another certificate is refused
        with pytest.raises(ValueError, match="isn't trusted yet"):
            email._send("me@example.com", "Hello", "Text", "", "")
        with pytest.raises(ValueError):
            email.trust("not a certificate")
        server.shutdown()
