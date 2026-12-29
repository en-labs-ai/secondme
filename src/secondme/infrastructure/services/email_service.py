"""Sends SecondMe's own mails (confirm an address, reset a password) through the company's mail server.

An admin fills in the server on the Account page; it is kept in SECONDME_HOME/email.json, the password encrypted.
A server with its own (self-signed) certificate works after the admin trusted exactly that certificate.
Sign-in to the mail server: PLAIN / LOGIN, or NTLM for an Exchange server that offers nothing else.
"""

from __future__ import annotations

import asyncio
import base64
import json
import smtplib
import ssl
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from html import escape
from pathlib import Path

from secondme.application.common.interfaces import IEmailService
from secondme.infrastructure.security import decrypt_secret, encrypt_secret
from secondme.infrastructure.services.tls import custom_context, describe_pem, system_context

_CONTEXT = "smtp:password"
FIELDS = ("host", "port", "sender_name", "sender_email", "username", "signup_domains")


class EmailService(IEmailService):
    def __init__(self, home_dir: Path, public_url: str = ""):
        self._file = Path(home_dir) / "email.json"
        self.public_url = public_url.rstrip("/")  # links in mails use only this, never the request's Host header

    def get(self) -> dict | None:
        try:
            data = json.loads(self._file.read_text(encoding="utf-8"))
            return {**{name: data[name] for name in FIELDS}, "has_password": bool(data["password_enc"])}
        except (OSError, ValueError, KeyError):
            return None

    @property
    def ready(self) -> bool:
        return bool(self.public_url and self.get())

    def save(self, values: dict, password: str) -> None:
        """An empty password keeps the saved one."""
        saved = json.loads(self._file.read_text(encoding="utf-8")) if self.get() else {}
        # Another server or user: the saved password isn't sent there.
        same = all(saved.get(name) == values[name] for name in ("host", "port", "username"))
        password_enc = encrypt_secret(password, _CONTEXT) if password else saved.get("password_enc", "") if same else ""
        certificate = saved.get("certificate", "") if (saved.get("host"), saved.get("port")) == (values["host"], values["port"]) else ""
        self._write({**{name: values[name] for name in FIELDS}, "password_enc": password_enc, "certificate": certificate})

    def _write(self, data: dict) -> None:
        self._file.write_text(json.dumps(data), encoding="utf-8")
        try:
            self._file.chmod(0o600)
        except OSError:
            pass

    def clear(self) -> None:
        self._file.unlink(missing_ok=True)

    async def certificate(self) -> dict:
        return await asyncio.to_thread(self._certificate)

    def _certificate(self) -> dict:
        settings = self.get()
        if settings is None:
            raise ValueError("The email server isn't set up")
        look = ssl.create_default_context()  # only to read the certificate: nothing is sent over this connection
        look.check_hostname, look.verify_mode = False, ssl.CERT_NONE
        try:
            with _connect(settings["host"], settings["port"], look) as server:
                if not _encrypted(server):
                    raise ValueError("The email server doesn't use a certificate")
                pem = ssl.DER_cert_to_PEM_cert(server.sock.getpeercert(binary_form=True))
        except (OSError, smtplib.SMTPException) as exc:
            raise ValueError(f"Can't reach the email server ({exc})") from exc
        return {"pem": pem, **describe_pem(pem)}

    def trust(self, pem: str) -> None:
        if self.get() is None:
            raise ValueError("The email server isn't set up")
        describe_pem(pem)  # ValueError when it isn't a certificate
        self._write({**json.loads(self._file.read_text(encoding="utf-8")), "certificate": pem})

    async def send(self, to: str, subject: str, text: str, button: str = "", url: str = "") -> None:
        await asyncio.to_thread(self._send, to, subject, text, button, url)

    def _send(self, to: str, subject: str, text: str, button: str, url: str) -> None:
        settings = self.get()
        if settings is None:
            raise ValueError("The email server isn't set up")
        message = EmailMessage()
        message["Subject"] = subject
        message["From"] = Address(settings["sender_name"], addr_spec=settings["sender_email"])
        message["To"] = to
        message["Date"] = formatdate(localtime=True)  # mails without these two easily count as spam
        message["Message-ID"] = make_msgid(domain=settings["sender_email"].split("@")[1])
        message.set_content(f"{text}\n\n{url}\n" if url else text)
        message.add_alternative(_html(subject, text, button, url), subtype="html")
        saved = json.loads(self._file.read_text(encoding="utf-8"))
        password = decrypt_secret(saved["password_enc"], _CONTEXT)
        if settings["username"] and not password:
            raise ValueError(f"Enter the password of {settings['username']} and save")
        try:
            with _connect(settings["host"], settings["port"], _trust(saved.get("certificate", ""))) as server:
                if settings["username"]:
                    _sign_in(server, settings["username"], password)
                server.send_message(message, settings["sender_email"], [to])
        except ssl.SSLCertVerificationError as exc:
            raise ValueError("The email server's certificate isn't trusted yet") from exc
        except smtplib.SMTPAuthenticationError as exc:
            raise ValueError(f"The email server refused the username or password ({_reply(exc)})") from exc
        except smtplib.SMTPRecipientsRefused as exc:
            code, reason = next(iter(exc.recipients.values()))
            raise ValueError(f"The email server refused {to} ({code} {reason.decode(errors='replace')})") from exc
        except smtplib.SMTPResponseException as exc:
            raise ValueError(f"The email server answered: {_reply(exc)}") from exc
        except (OSError, smtplib.SMTPException) as exc:
            raise ValueError(f"Can't reach the email server {settings['host']}:{settings['port']} ({exc})") from exc


def _trust(certificate: str) -> ssl.SSLContext:
    if not certificate:
        return system_context()
    context = custom_context(certificate)
    context.check_hostname = False  # exactly this one certificate is accepted, whatever name is written in it
    return context


def _encrypted(server: smtplib.SMTP) -> bool:
    return isinstance(server.sock, ssl.SSLSocket) or hasattr(server.sock, "cipher")


def _connect(host: str, port: int, context: ssl.SSLContext) -> smtplib.SMTP:
    if port == 465:
        return smtplib.SMTP_SSL(host, port, timeout=20, context=context)
    server = smtplib.SMTP(host, port, timeout=20)
    server.ehlo()
    if server.has_extn("starttls"):
        server.starttls(context=context)
        server.ehlo()
    return server


def _sign_in(server: smtplib.SMTP, username: str, password: str) -> None:
    methods = server.esmtp_features.get("auth", "").upper().split()
    if "NTLM" in methods and not (_encrypted(server) and {"PLAIN", "LOGIN"} & set(methods)):
        _ntlm(server, username, password)  # never sends the password itself
    elif methods:
        server.login(username, password)
    # no sign-in offered: the server trusts this computer's address


def _ntlm(server: smtplib.SMTP, username: str, password: str) -> None:
    try:
        import spnego
    except ImportError as exc:
        raise ValueError("This email server needs NTLM: pip install pyspnego") from exc
    client = spnego.client(username, password, protocol="ntlm", options=spnego.NegotiateOptions.use_ntlm)
    code, answer = server.docmd("AUTH", "NTLM " + base64.b64encode(client.step()).decode())
    if code == 334:
        code, answer = server.docmd(base64.b64encode(client.step(base64.b64decode(answer))).decode())
    if code != 235:
        raise smtplib.SMTPAuthenticationError(code, answer)


def _reply(exc: smtplib.SMTPResponseException) -> str:
    reason = exc.smtp_error
    return f"{exc.smtp_code} {reason.decode(errors='replace') if isinstance(reason, bytes) else reason}"


def _html(title: str, text: str, button: str, url: str) -> str:
    paragraphs = "".join(f'<p style="margin:0 0 14px">{escape(part)}</p>' for part in text.split("\n\n"))
    link = (f'<p style="margin:22px 0"><a href="{escape(url)}" style="background:#c6f432;color:#0e0f13;padding:12px 22px;'
            f'border-radius:8px;text-decoration:none;font-weight:600">{escape(button)}</a></p>'
            f'<p style="margin:0;color:#777;font-size:12px;word-break:break-all">Or open this address:<br>{escape(url)}</p>') if url else ""
    return (f'<div style="font-family:Segoe UI,Arial,sans-serif;font-size:15px;color:#222;max-width:520px;margin:0 auto;padding:24px">'
            f'<h2 style="margin:0 0 18px">{escape(title)}</h2>{paragraphs}{link}</div>')
