---
title: "Building a Local Certificate Authority for Monkeytype"
date: 2026-12-15
categories:
  - Technical Research
tags:
  - Linux
  - Docker
  - HTTPS
  - TLS
  - Caddy
  - Certificate Authority
excerpt: "Investigating a browser secure-context error and configuring local HTTPS for a Docker-hosted Monkeytype instance."
toc: true
toc_label: "On this page"
toc_icon: "list"
read_time: true
classes: wide
---

# 1.0.0 Introduction
I installed [Monkeytype](https://monkeytype.com) on my Ubuntu VM running on a Kali host machine to improve my typing speed and accuracy skills. The application was deployed in its own Docker container. 

I could access Monkeytype through the Ubuntu VM's browser using "http://localhost:31800". However, when I attempted to access it from the Kali host machine using the Ubuntu VM's IP address, the application produced the following JavaScript error:

**`"Uncaught TypeError: crypto.randomUUID is not a function"`**

What caught my attention was that OWASP Juice Shop which is running on a separate docker container on the same Ubuntu VM was accessible from the Kali host using HTTP.
 
After going through the developer options of both web apps I discovered that Monkeytype requires `crypto.randomUUID()` a function that is only available in `secure context` while Juice Shop does not require that function. After doing some digging on the web I discovered what constitutes a secure context which I detailed in the next section.
![Initial problem](/assets/images/monkeytype/Initial%20problem.png)

# 2.0.0 Problem Statement

Monkeytype worked when accessed through the Ubuntu VM's loopback address but encountered a JavaScript error when accessed through the VM's private IP address from the Kali host.

The difference between these two access methods raised an important question: why would the same application behave differently depending on the address used to reach it?

The investigation focused on browser origin security, secure contexts and the requirements for exposing security-sensitive browser APIs.

## 2.0.1 Background

### Homelab environment

My homelab uses the "192.168.56.0/24" network. The virtual machine is connected through a NAT-based network configuration, allowing communication between the host and the virtual machines in the lab.

I use Ubuntu 22.04 LTS as the virtual machine and Docker as the application deployment platform.

Monkeytype runs inside its own Docker container. Docker port publishing is configured as:

`31800:80`

The first value represents the port published on the Ubuntu VM, while the second represents the port inside the container.

This allows me to access Monkeytype through the Ubuntu VM's browser using:

`http://localhost:31800`

From the Kali host, I access the same service through the VM's IP address:

`http://192.168.56.x:31800`

These two URLs reach the same application, but they do not represent the same browser origin.

#### Understanding web origins

In web security, an origin is the combination of three components:
1. Scheme: The protocol used, such as HTTP or HTTPS.
2. Host: The domain name or IP address identifying the server.
3. Port: The network port through which the service is accessed.

An origin is determined by this combination. Changing any of these components can result in a different origin.

For example:

| Component | VM browser| Kali host browser |
| --- | --- | --- |
| Scheme | HTTP | HTTP |
| Host | localhost | 192.168.56.x |
| Port| 31800 | 31800 |

Although the scheme and port remain the same, the hostname changes. Consequently, the browser treats these URLs as different origins.

```mermaid
flowchart TB
    A["http://localhost:31800"] --> B["Scheme: http"]
    A --> C["Host: localhost"]
    A --> D["Port: 31800"]

    E["http://192.168.56.x:31800"] --> F["Scheme: http"]
    E --> G["Host: 192.168.56.x"]
    E --> H["Port: 31800"]

    B -. "Same" .- F
    D -. "Same" .- H
    C -. "Different" .- G

    I["Different origins"]
    C --> I
    G --> I
```

The distinction is important because browsers use origins as security boundaries. The Same-Origin Policy, for example, restricts certain interactions between resources belonging to different origins.

#### Understanding secure contexts

 *[Secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts)* is web platform concept that is, a browser context which the browser considers sufficiently authenticated and confidentiality guaranteed that it exposes powerful gated APIs to it. 
 
 The idea is to keep features like geolocation, camera/microphone access and crypto.randomUUID() away from content that may have been tampered with. The rules for secure context are defined in the **[W3C Secure Contexts spec](https://www.w3.org/TR/secure-contexts/)** and one of the core points is **Delivered over a potentially trustworthy origin and environment**: 
 
 That means `https://` and `wss://` URLs, plus `file://` URLs are "generally considered secure". Also, loopback addresses: `http://localhost, http://127.0.0.1,` and `http://[::1]` are treated as trustworthy because the traffic never leaves the machine. 
 
 In my setup the the Ubuntu VM's browser accessed Monkeytype through `localhost` which receives this treatment. The Kali host, however, accessed the application through the VM's private IP address over HTTP.
 
 A private IP does not automatically receive the same secure-context treatment. As a result, the browser did not consider the host accessed application a secure-context.
 
The `crypto.randomUUID()` function is restricted to secure contexts. This explains why it was unavailable in the original host-browser access method. From the broader **Web Crypto API** not every Web Crypto feature is entirely unavailable in insecure contexts. 
 
## 2.0.2 Objectives

The investigation had the following objectives:

- Understand why Monkeytype behaved differently when accessed through `localhost` and the VM's IP address.
- Understand the relationship between browser origins and secure contexts.
- Configure a local HTTPS endpoint for Monkeytype.
- Create and use a private Certificate Authority(CA) to issue a certificate for the local hostname.
- Configure Caddy to act a a reverse proxy for the application.
- Verify that the browser trusted the certificate and exposed `crypto.randomUUID()`

## 2.0.3 Scope and Limitations

This investigation focuses on providing trusted HTTPS access to a locally hosted Docker application. 

The implementation uses a private CA and a locally issued server certificate. It is intended for a controlled homelab environment rather than a publicly acceddible production service. 

The investigation does not attempt to build a publicly trusted certificate authority, deploy a production PKI, or expose the vulnerable applications to the public internet.

# 3.0.0 Environment and Requirements

| Component | Details |
|---|---|
| Host Operating System | Kali Linux |
| Runtime / Platform |QEMU/KVM |
| Virtual Machine |Ubuntu 22.04 LTS|
| Application platform | Docker |
| Application | Monkeytype |
| Virtual Network | 192.168.56.0/24 |
| Published port | "31800:80" |
| Reverse proxy | Caddy |
| Local hostname | "monkeytype.local" |
| HTTPS certificate | Locally issued certificate |
| Certificate authority | Private CA |

The implementation also required access to the Kali host's browser and the ability to configure local hostname resolution and certificate trust.

# 4.0.0 Initial Investigation

## 4.0.1 Initial State

Before making any changes, Monkeytype was accessible from the Ubuntu VM using:

`http://localhost:31800`

However, accessing the application from the Kali host through the VM's IP address produced:

`Uncaught TypeError: crypto.randomUUID is not a function`

The error suggested that the application was attempting to use a browser API that was unavailable in the current context.

## 4.0.2 Investigation Methodology

Rather than immediately changing the Docker deployment, I investigated the browser environment.

The first step was to examine the browser's secure-context status and the availability of the affected Javascript function.

The following checks are useful:
| Check | Purpose |
| --- | --- |
| "window.location.origin" | Identifies the current browser origin |
| "window.isSecureContext" | Reports whether the current context is considered secure |
| "typeof crypto.randomUUID" | Checks whether the UUID generation function is available |


##### Screenshot with the checks shown in the host browser
![Screenshot with the checks shown](/assets/images/monkeytype/Initial%20problem.png)

##### Screenshot with the same checks in the Ubuntu browser
![](/assets/images/monkeytype/Ubuntu_status.png)

## 4.0.3 Observations

The investigation established that the two access methods produced different browser security results.

The localhost address was treated as potentially trustworthy, while the private IP address accessed over HTTP was not.

This identified the browser's secure-context requirement as the relevant issue rather than a failure of Docker port publishing.

The problem therefore required a solution at the HTTPS and certificate-trust level.

# 5.0.0 Implementation

### Certificate Authority(CA)

A **Certificate Authority** is an entity responsible for issuing and signing **digital certificates**.

Its primary role is to establish trust between communicating parties by associating a public key with an identity.

For example, when you visit:

https://example.com

Your browser needs a way to establish that the public key presented by the server genuinely belongs to `example.com`.

A CA helps establish that association by digitally signing a certificate containing the server's identity and *public key*.

#### What is a Root Certificate Authority?
A Root CA is the starting point of a certificate trust hierarchy.

It is generally represented by a self-signed certificate and has the authority to sign subordinate CA certificates or end-entity certificates, depending on its configuration and intended use.

In my investigation, I am creating a Root CA myself because I don't need a publicly trusted CA for a private homelab environment.
![](https://www.futurex.com/hs-fs/hubfs/Understanding%20Root%20CAs_ca%20hierarchy_blog%20image.png?width=1200&height=634&name=Understanding%20Root%20CAs_ca%20hierarchy_blog%20image.png)

My trust hierarchy will be:
- Root CA: My own private authority.
- Server certificate: Identifies monkeytype.local.
- Caddy: Presents the server certificate to connecting clients.
- Kali: Trusts the Root CA and uses it to validate the server certificate.

#### Why create my own Root CA?
I originally encountered a browser security issue because Monkeytype was being accessed over HTTP through a private IP address.

I wanted to access it over HTTPS using a local hostname.

A publicly trusted CA isn't necessary for this environment. Instead, I can create my own CA and explicitly trust it on my Kali host.

This gives me control over certificate issuance and validation within my lab.

There is one important distinction:

**Creating a Root CA does not automatically make it trusted.**

I must separately install its public certificate into the client's trust store.

#### Understanding the files I will generate
Before executing OpenSSL commands, you should understand the purpose of each file.

| File |	Purpose |
| --- | --- |
| rootCA.key |	Private key used by the CA to sign certificates. |
| rootCA.crt |	Public certificate representing the Root CA. |
| monkeytype.key |	Private key belonging to the Monkeytype server. |
| monkeytype.csr |	Certificate Signing Request (CSR) containing the server's public key and requested identity information. |
| monkeytype.ext |	Defines extensions the CA applies to the issued server certificate. |
| monkeytype.crt |	Final server certificate signed by my Root CA. |

The relationship is important:
- The Root CA private key signs the server certificate.
- The server's private key corresponds to the public key in its CSR and certificate.
- Kali trusts the Root CA certificate, not the server's private key.

#### How the pieces work together
![](https://lanit.com.vn/wp-content/uploads/2023/08/csr-1.png)
1. Create a Root CA key pair.
2. Create a self-signed Root CA certificate.
3. Generate the Monkeytype server key pair.
4. Create a CSR containing the server's public key and identity.
5. My Root CA signs the CSR, applying the required extensions.
6. Caddy presents the resulting server certificate.
7. Kali validates the certificate using its trusted Root CA.

### Implementation of proposed solution

The solution involved creating a local certificate authority, issuing a server certificate for a local hostname, `monkeytype.local`, configuring Caddy as a reverse proxy and establishing trust for the CA certificate on the client machine.

The resulting request flow was:

``` text
Kali Linux — Firefox
  |
  | https://monkeytype.local:443
  | trusts Local Lab Root CA
  v
Ubuntu 22.04 VM — Caddy
  |
  | http://127.0.0.1:31800
  v
Docker container: local-monkeytype
```

Caddy terminates the HTTPS connection and forwards requests to the existing Monkeytype service.

This means the application can continue listening on its existing HTTP port inside the local environment, while the browser communicates with Caddy over HTTPS.

### Important paths and files

#### Ubuntu VM
``` text
/home/ubuntu/monkeytype-pki/
├── ca/
│   └── rootCA.crt
├── certs/
│   └── monkeytype.crt
├── csr/
│   ├── monkeytype.csr
│   └── monkeytype.ext
└── private/
    ├── rootCA.key
    └── monkeytype.key

/etc/caddy/
├── Caddyfile
└── certs/
    ├── monkeytype.crt
    └── monkeytype.key
```

#### Kali host

``` text
/etc/hosts
/usr/local/share/ca-certificates/monkeytype-local-root-ca.crt
~/monkeytype-certs/rootCA.crt
```

------------------------------------------------------------------------

# Part A --- Ubuntu VM commands
## 5.0.1 Installing Caddy

The VM was Ubuntu 22.04.5 LTS (`jammy`, `amd64`). Caddy was installed
from its official Debian package repository, not via Snap.

### Install repository prerequisites

``` bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
```

-   `sudo`: runs the command with administrator privileges.
-   `apt install`: installs packages from configured APT repositories.
-   `-y`: automatically confirms the installation.
-   The keyring packages provide repository-signing key support.
-   `apt-transport-https` supports HTTPS APT sources (on modern Ubuntu
    this functionality is generally built into APT, but it was included
    in the setup).
-   `curl` downloads data from URLs.

![Image here](/assets/images/monkeytype/repo_prerequisites.png)

### Add Caddy's repository signing key

``` bash
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
```

-   `curl`: downloads the public repository signing key.
-   `-1`: uses TLS 1.0 or later; it does not mean "download one file".
-   `-s`: silent mode.
-   `-L`: follows redirects.
-   `-f`: fails on HTTP error responses.
-   `|`: sends the downloaded bytes to the next command.
-   `gpg --dearmor`: converts the ASCII-armored key into binary OpenPGP
    keyring format.
-   `-o`: writes the output to the specified keyring path.
-   This is the repository's public verification key, not the Monkeytype
    TLS private key.

![Image here](/assets/images/monkeytype/repo_signing_key.png)

### Add the Caddy APT repository

``` bash
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/deb.debian.txt \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
```

-   Downloads the repository definition and writes it to the APT sources
    directory.
-   `tee` writes standard input to a file. `sudo` is applied to `tee`
    because the destination is root-owned.

![Image here](/assets/images/monkeytype/configuring_repo.png)

### Make the repository files readable and install Caddy

``` bash
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg
sudo chmod o+r /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install caddy
caddy version
```

-   `chmod o+r`: adds read permission for "others" on the repository key
    and source-list files, allowing APT to read them.

The installed version reported during setup was `v2.11.9`.

![Image here](/assets/images/monkeytype/caddy_installation.png)

## 5.0.2 Creating the PKI workspace

The workspace is organized into separate directories for the CA
certificate, server certificate, CSR/configuration, and private keys.

``` bash
mkdir -p ~/monkeytype-pki/{ca,certs,csr,private}
chmod 700 ~/monkeytype-pki/private
```

-   The `private` directory contains private keys and must not be
    readable by other users.

![Image here](/assets/images/monkeytype/creating_pki_dir.png)

## 5.0.3 Generate the Root CA private key

``` bash
cd ~/monkeytype-pki
openssl genpkey \
  -algorithm RSA \
  -aes-256-cbc \
  -pkeyopt rsa_keygen_bits:4096 \
  -out private/rootCA.key
```

-   `openssl genpkey`: generates a private key.
-   `-algorithm RSA`: selects RSA.
-   `-aes-256-cbc`: encrypts the private-key file with a passphrase
    using AES-256-CBC.
-   `-pkeyopt rsa_keygen_bits:4096`: requests a 4096-bit RSA key.
-   `-out`: writes the key to the specified file.
-   OpenSSL prompts for a passphrase. The passphrase protects the CA key
    at rest.

![Image here](/assets/images/monkeytype/rootCA_private_key_generation.png)

## 5.0.4 Create the self-signed Root CA certificate

``` bash
openssl req -x509 -new \
  -key private/rootCA.key \
  -sha256 \
  -days 3650 \
  -out ca/rootCA.crt
```

-   `openssl req`: creates and processes certificate requests.
-   `-x509`: creates a self-signed X.509 certificate rather than a CSR.
-   `-new`: creates a new certificate.
-   `-key`: identifies the CA private key used to sign the certificate.
-   `-sha256`: uses SHA-256 for the signature.
-   `-days 3650`: sets a validity period of 3650 days.
-   `-out`: writes the public Root CA certificate.
-   The identity fields entered interactively included `C=ZW`, Masvingo
    location fields, organization `Local Lab PKI`, OU `Development`, and
    CN `Monkeytype Local Root CA`.

The Root CA certificate is public and is what clients trust. The Root CA
private key is secret and is used to sign certificates.

![Image here](/assets/images/monkeytype/self_signed_root_ca.png)

## 5.0.5 Generate the Monkeytype server private key

``` bash
openssl genpkey \
  -algorithm RSA \
  -pkeyopt rsa_keygen_bits:2048 \
  -out private/monkeytype.key
```

This creates a separate 2048-bit RSA private key for the HTTPS server.
Unlike the CA key, this key was deliberately left unencrypted so Caddy
can start without an interactive passphrase prompt.

Verify the key:

``` bash
openssl pkey -in private/monkeytype.key -check -noout
```

-   `openssl pkey`: reads and processes a private key.
-   `-in`: specifies the key file.
-   `-check`: checks key consistency.
-   `-noout`: suppresses printing the key.
-   Expected result: `Key is valid`.

![Image here](/assets/images/monkeytype/monkeytype_server_private_key.png)

## 5.0.6 Create and verify the server CSR

``` bash
openssl req -new \
  -key private/monkeytype.key \
  -out csr/monkeytype.csr \
  -subj "/C=ZW/ST=Harare/L=Harare/O=Local Lab/OU=Development/CN=monkeytype.local"
```

-   `-new`: creates a new CSR.
-   `-key`: uses the Monkeytype server private key.
-   `-out`: writes the CSR.
-   `-subj`: supplies the requested subject identity without interactive
    prompts.
-   The private key is not included in the CSR. The CSR contains the
    public key and is signed using the corresponding private key to
    prove possession.

Verify the CSR's self-signature:

``` bash
openssl req -in csr/monkeytype.csr -verify -noout
```

-   `-verify`: checks the CSR signature.
-   `-noout`: does not print the full CSR.
-   Expected result: verification successful.

![Image here](/assets/images/monkeytype/server_csr_creation.png)

## 5.0.7 Defining certificate extensions

The file `csr/monkeytype.ext` contained:

``` ini
[server_cert]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = @alt_names

[alt_names]
DNS.1 = monkeytype.local
```

Meaning:

-   `CA:FALSE`: this is an end-entity/server certificate, not a CA
    certificate.
-   `digitalSignature`: permits digital-signature use, which supports
    TLS server authentication.
-   `serverAuth`: identifies the intended extended use as TLS server
    authentication.
-   `subjectAltName`: lists the hostname clients must verify.
-   `DNS.1 = monkeytype.local`: the certificate is valid for this DNS
    hostname.

Modern hostname verification uses SAN. The Common Name alone is not
sufficient.

![Image here](/assets/images/monkeytype/creating_ext.png)

## 5.0.8 Sign the server CSR with the Root CA

``` bash
openssl x509 -req \
  -in csr/monkeytype.csr \
  -CA ca/rootCA.crt \
  -CAkey private/rootCA.key \
  -CAcreateserial \
  -out certs/monkeytype.crt \
  -days 365 \
  -sha256 \
  -extfile csr/monkeytype.ext \
  -extensions server_cert
```

-   `openssl x509 -req`: creates an X.509 certificate from a CSR.
-   `-in`: selects the CSR.
-   `-CA`: selects the CA certificate.
-   `-CAkey`: selects the CA private key used to sign the CSR.
-   `-CAcreateserial`: creates a serial-number file if one does not
    exist.
-   `-out`: writes the signed server certificate.
-   `-days 365`: sets the server certificate validity to 365 days.
-   `-sha256`: uses SHA-256 for the signature.
-   `-extfile`: reads the extension definitions from the configuration
    file.
-   `-extensions server_cert`: applies the `[server_cert]` section.

Verify the issued certificate:

``` bash
openssl verify -CAfile ca/rootCA.crt certs/monkeytype.crt
```

-   `openssl verify`: validates a certificate chain.
-   `-CAfile`: supplies the trusted Root CA certificate.
-   The final argument is the certificate being verified.
-   Expected result: `certs/monkeytype.crt: OK`.

Inspect certificate details and SAN:

``` bash
openssl x509 -in certs/monkeytype.crt -noout -text
```

-   `openssl x509`: reads X.509 certificates.
-   `-in`: selects the certificate file.
-   `-noout`: suppresses PEM output.
-   `-text`: displays human-readable certificate fields, including
    issuer, subject, validity, Basic Constraints, Key Usage, Extended
    Key Usage, and SAN.

![Image here](/assets/images/monkeytype/Sign_the_server_CSR_with_the_Root_CA.png)

## 5.0.9 Install the certificate and key for Caddy

``` bash
sudo mkdir -p /etc/caddy/certs
sudo chown root:caddy /etc/caddy/certs
sudo chmod 750 /etc/caddy/certs

sudo cp ~/monkeytype-pki/certs/monkeytype.crt /etc/caddy/certs/
sudo cp ~/monkeytype-pki/private/monkeytype.key /etc/caddy/certs/

sudo chown root:caddy /etc/caddy/certs/monkeytype.crt
sudo chown root:caddy /etc/caddy/certs/monkeytype.key
sudo chmod 640 /etc/caddy/certs/monkeytype.crt
sudo chmod 640 /etc/caddy/certs/monkeytype.key

sudo ls -l /etc/caddy/certs
```

Command meanings:

-   `chown root:caddy`: makes root the owner and the `caddy` group the
    group owner.
-   `chmod 750`: root can read/write/traverse; members of the `caddy`
    group can read/traverse; others have no access.
-   `cp`: copies the server certificate and server private key into
    Caddy's directory.
-   `chmod 640`: root can read/write; the `caddy` group can read; others
    receive no permissions.

**Important:** the Root CA private key `rootCA.key` was not copied into
`/etc/caddy/certs/`. Caddy only needs the server certificate and
matching server private key.

![Image here](/assets/images/monkeytype/Install_the_certificate_and_key_for_Caddy.png)

## 5.1.0 Configuring Caddy

`/etc/caddy/Caddyfile`:

``` caddyfile
monkeytype.local {
    tls /etc/caddy/certs/monkeytype.crt /etc/caddy/certs/monkeytype.key

    reverse_proxy 127.0.0.1:31800
}
```

-   `monkeytype.local`: the site address Caddy serves.
-   `tls`: tells Caddy to use the supplied certificate and private key.
-   `reverse_proxy`: forwards incoming requests to the local Monkeytype
    frontend.
-   `127.0.0.1:31800`: the frontend is reached over the Ubuntu VM's
    loopback interface.

Validate the configuration:

``` bash
sudo caddy validate --config /etc/caddy/Caddyfile
```

-   `caddy validate`: checks whether the configuration is valid.
-   `--config`: identifies the configuration file.
-   Expected result: `Valid configuration`.

Reload Caddy after configuration changes:

``` bash
sudo systemctl reload caddy
```

Check whether something is listening on TCP port 443:

``` bash
sudo ss -tulpn | grep ':443'
```

-   `ss`: displays socket information.
-   `-t`: TCP sockets.
-   `-u`: UDP sockets.
-   `-l`: listening sockets.

![Image here](/assets/images/monkeytype/caddy_config.png)

------------------------------------------------------------------------

## Part B --- Kali Linux host commands (Commands here won't have screenshots for security reasons)

## 5.1.1 Add the local hostname mapping

The Kali `/etc/hosts` file contains:

``` text
192.168.56.209 monkeytype.local
```

This maps the local hostname directly to the Ubuntu VM's current IP
address. It avoids needing a DNS server for this lab hostname.

Check name resolution:

``` bash
getent hosts monkeytype.local
```

-   `getent hosts`: asks the system's configured name-service system to
    resolve the hostname.
-   Expected output includes `192.168.56.209 monkeytype.local`.

If the VM's IP address changes, update the mapping.

## 5.1.2 Transfering the public Root CA certificate

On Kali:

``` bash
mkdir -p ~/monkeytype-certs
scp ubuntu@192.168.56.209:~/monkeytype-pki/ca/rootCA.crt ~/monkeytype-certs/
```

-   `scp`: securely copies a file over SSH.
-   `ubuntu@192.168.56.209`: remote username and VM address.
-   The source path is the Root CA **certificate**, not its private key.
-   The final argument is the destination directory on Kali.

## 5.1.3 Inspect the Root CA certificate

``` bash
openssl x509 -in ~/monkeytype-certs/rootCA.crt \
  -noout -subject -issuer -fingerprint -sha256
```

-   `-subject`: displays the certificate subject.
-   `-issuer`: displays who issued it.
-   `-fingerprint -sha256`: displays a SHA-256 fingerprint useful for
    comparing certificate identity.
-   This is a public certificate inspection operation.

## 5.1.4 Add the Root CA to Kali's trust store

``` bash
sudo cp ~/monkeytype-certs/rootCA.crt \
  /usr/local/share/ca-certificates/monkeytype-local-root-ca.crt
sudo update-ca-certificates
```

-   `cp`: places the public CA certificate in the local
    administrator-managed CA directory.
-   The `.crt` extension is used by the system CA update process.
-   `update-ca-certificates`: updates the system's consolidated CA trust
    store and certificate links.
-   This is what makes the local CA trusted by applications that use the
    system trust store.

Verify the CA certificate against the system bundle:

Find the installed certificate:
```bash
sudo find /usr/local/share/ca-certificates/ -type f
```

Expected Output:
```text
/usr/local/share/ca-certificates/monkeytype-local-root-ca.crt
```

Then run:
```bash
openssl verify \
-CAfile /etc/ssl/certs/ca-certificates.crt \
/usr/local/share/ca-certificates/monkeytype-local-root-ca.crt
```
Expected Output:
```text
/usr/local/share/ca-certificates/monkeytype-local-root-ca.crt: OK
```

Verification of the actual server certificate once Caddy is configured for HTTPS:
```bash
openssl s_client \
-connect monkeytype.local:443 \
-servername monkeytype.local \
-verify_hostname monkeytype.local \
-verify_return_error \
-CAfile /etc/ssl/certs/ca-certificates.crt
```

Look for:
```text
Verify return code: 0 (ok)
``` 

That will confirm the complete TLS certificate chain and hostname validation.


------------------------------------------------------------------------


# 6. Verification and Testing

After configuring the local hostname, certificate, trust and reverse proxy, I tested the application again from the browser.

The intended access address was:

"https://monkeytype.local"

The verification process covered the connection, certificate and browser APIs.

## 6.1 HTTPS access

I confirmed that the browser could open Monkeytype using the HTTPS URL.

This demonstrated that the browser could establish a connection to the Caddy reverse proxy and reach the application.

## 6.2 Certificate validation

I checked the certificate presented for "monkeytype.local".

The certificate was recognised as valid and trusted by the client after installing the private CA certificate.

The hostname also needed to match the identity included in the server certificate.

## 6.3 Secure-context verification

I repeated the JavaScript checks in the browser console:

window.location.origin
// "https://monkeytype.local"

window.isSecureContext
// true

typeof crypto.randomUUID
// "function"

The results confirmed that:

- The browser was accessing the HTTPS origin.
- The browser considered the context secure.
- The "crypto.randomUUID()" function was available.

## 6.4 Application verification

Finally, I confirmed that Monkeytype loaded successfully through the new HTTPS endpoint.

The original error was no longer encountered during the verification checks.

![Image here](/assets/images/monkeytype/final_test.png)

# 7. Challenges and Troubleshooting

The implementation involved more than simply enabling HTTPS. Certificate trust, file permissions and reverse-proxy configuration all needed to work together.

One of the challenges was ensuring that Caddy could access the certificate and private key.

The certificate directory was configured with restricted permissions:

`/etc/caddy/certs`

The directory was owned by **root:caddy** and configured with mode *"750"*.

This restricted access to the directory while allowing the appropriate service group to read its contents.

The certificate and key permissions also needed to permit Caddy to read them.

Caddy's configuration was validated before relying on the reverse proxy.

The final configuration was then tested by accessing the HTTPS hostname from the client browser.


# 8. Findings and Discussion

This investigation demonstrated that an application can be reachable through multiple URLs while behaving differently in the browser because the URLs represent different origins and security contexts.

The original problem was not caused by Docker failing to publish the application port. Docker was successfully making the application reachable.

The problem was related to the browser's secure-context requirements.

The localhost exception explains why the application worked through the Ubuntu VM's browser even though the connection used HTTP. The browser treats loopback origins as potentially trustworthy.

When the same application was accessed through the VM's private IP address over HTTP, that exception no longer applied.

The private CA and locally issued server certificate provided a way to establish a trusted HTTPS endpoint within the homelab.

Caddy acted as the reverse proxy, handling the browser-facing TLS connection and forwarding requests to the existing Monkeytype service.

The investigation also reinforced the distinction between several related technologies:

- Docker port publishing makes a container service reachable through a port on its host.
- NAT translates network addresses between network interfaces.
- HTTPS provides an encrypted connection and server authentication when certificate validation succeeds.
- A Certificate Authority establishes trust by signing certificates.
- A reverse proxy receives client requests and forwards them to upstream services.
- A secure context determines whether the browser exposes certain security-sensitive APIs.

These technologies solve different problems, but they work together in this implementation.


# 9. Limitations and Future Improvements

The solution is suitable for a controlled homelab environment, but it is not a replacement for a production PKI.

There are several areas that could be improved in a future iteration:

1. Certificate lifecycle management: Establish a documented process for certificate renewal and replacement.
2. CA key protection: Improve the protection and backup strategy for the private CA key.
3. Additional clients: Test certificate distribution and trust on other devices that need to access the application.
4. Hostname management: Document how local hostnames are resolved across the homelab.
5. Access control: Consider additional restrictions on which machines can reach the reverse proxy and application.
6. Monitoring: Introduce monitoring for certificate expiry and reverse-proxy availability.

These improvements would make the setup easier to maintain as the homelab grows.

# 10. Conclusion

The investigation began with a JavaScript error encountered when accessing a locally deployed Monkeytype instance through the Ubuntu VM's IP address.

By examining the browser's origin and secure-context behaviour, I identified why the application behaved differently when accessed through localhost and through the private IP address.

I then implemented a local HTTPS solution using a private Certificate Authority, a locally issued server certificate and Caddy as a reverse proxy.

The final browser checks confirmed that the HTTPS origin was considered secure and that "crypto.randomUUID()" was available.

Beyond resolving the original issue, the exercise provided practical experience with local PKI, certificate trust, TLS, reverse proxies and browser security boundaries.

# References

1. "W3C – Secure Contexts" (https://www.w3.org/TR/secure-contexts/)
2. "MDN – Secure Contexts" (https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts)
3. "MDN – Crypto.randomUUID()" (https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID)
4. "Docker Documentation – Port publishing and mapping" (https://docs.docker.com/engine/network/port-publishing/)
5. "Caddy Documentation – Reverse Proxy" (https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
6. "MDN – Same-Origin Policy" (https://developer.mozilla.org/en-US/docs/Web/Security/Same-origin_policy)
