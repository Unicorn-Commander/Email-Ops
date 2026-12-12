"""Shared sanitisation for OUTBOUND attachment filenames (EO-PATH-7 / R3.3 / R4.2).

A caller-supplied attachment name reaches a MIME Content-Disposition header on
the SMTP/MIME lanes (Gmail's raw RFC 2822 build) and a JSON body field that the
provider re-serialises into a header (Microsoft Graph's fileAttachment.name).
Every lane must scrub it the same way, so the sanitizer lives here, not in one
provider.
"""


def safe_attachment_filename(value: object) -> str:
    """Strip control characters and double quotes from an attachment filename.

    All C0 controls (0x00-0x1F, includes the CR/LF pair), DEL (0x7F) and C1
    controls (0x80-0x9F, includes NEL which some stacks fold to a line break)
    would inject header lines (and the stdlib raises on some of them, failing
    the whole send); a double quote would close the parameter early.
    """
    name = str(value or 'attachment')
    name = ''.join(
        ch for ch in name
        if ord(ch) >= 0x20
        and ord(ch) != 0x7F
        and not (0x80 <= ord(ch) <= 0x9F)
        and ch != '"'
    )
    return name.strip() or 'attachment'
