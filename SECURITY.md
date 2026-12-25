# Security Policy

## Reporting a vulnerability

Please report security issues privately by email to
hamed.m.abdelalim@gmail.com with "autonodus security" in the subject.
Do not open a public issue for a vulnerability until a fix is available.

Include the version, a minimal reproduction, and the impact you observed.
You will get an acknowledgement when the report is read; fixes are
released as patch versions with the issue credited if you want.

## Scope notes

autonodus runs in-process in your Node.js service. Its decision log and
shadow-mode output expose operational signals about your service, so
protect any route that serves them the way you would protect an admin
endpoint. The optional model strategy sends sanitised diagnostics to the
provider you configure; review what leaves your process before enabling
it in production.
