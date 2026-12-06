# Repackages the published Linux .deb for Nix. The app bundles its own
# Electron and Node, so nothing is built from source here; autoPatchelfHook
# points the prebuilt binaries at Nix store libraries.
{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  dpkg,
  makeShellWrapper,
  wrapGAppsHook3,
  alsa-lib,
  at-spi2-atk,
  at-spi2-core,
  cairo,
  cups,
  dbus,
  expat,
  glib,
  gtk3,
  libdrm,
  libgbm,
  libGL,
  libnotify,
  libsecret,
  libuuid,
  libxkbcommon,
  nspr,
  nss,
  pango,
  systemd,
  util-linux,
  xdg-utils,
  xorg,
}:

let
  sources = lib.importJSON ./sources.json;
  source =
    sources.${stdenv.hostPlatform.system}
      or (throw "PiChamber has no Nix package for ${stdenv.hostPlatform.system}");
in
stdenv.mkDerivation {
  pname = "pichamber";
  inherit (sources) version;

  src = fetchurl { inherit (source) url hash; };

  nativeBuildInputs = [
    autoPatchelfHook
    dpkg
    makeShellWrapper
    wrapGAppsHook3
  ];

  buildInputs = [
    alsa-lib
    at-spi2-atk
    at-spi2-core
    cairo
    cups
    dbus
    expat
    glib
    gtk3
    libdrm
    libgbm
    libnotify
    libsecret
    libuuid
    libxkbcommon
    nspr
    nss
    pango
    stdenv.cc.cc.lib
    xorg.libX11
    xorg.libXcomposite
    xorg.libXdamage
    xorg.libXext
    xorg.libXfixes
    xorg.libXrandr
    xorg.libXtst
    xorg.libxcb
    xorg.libxshmfence
  ];

  # Loaded with dlopen at run time, so autoPatchelfHook cannot see them.
  # Appended to every patched library rather than only the executable,
  # because ANGLE's libEGL.so is what opens libGL.so.1.
  appendRunpaths = [
    (lib.makeLibraryPath [
      libGL
      libnotify
      libsecret
      systemd
    ])
  ];

  # bun-pty ships musl builds next to the glibc ones; Electron never loads them.
  autoPatchelfIgnoreMissingDeps = [
    "libc.musl-x86_64.so.1"
    "libc.musl-aarch64.so.1"
  ];

  unpackPhase = ''
    runHook preUnpack
    dpkg-deb --fsys-tarfile "$src" | tar -x --no-same-owner --no-same-permissions
    runHook postUnpack
  '';

  dontWrapGApps = true;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/bin" "$out/share"
    cp -r opt "$out/opt"
    cp -r usr/share/icons "$out/share/icons"
    install -Dm644 usr/share/applications/pichamber.desktop "$out/share/applications/pichamber.desktop"
    substituteInPlace "$out/share/applications/pichamber.desktop" \
      --replace-fail "Exec=/opt/PiChamber/pichamber" "Exec=pichamber"

    # The in-app updater reads this file. `nix` turns it off, because the
    # store is read-only and Nix owns upgrades.
    echo nix > "$out/opt/PiChamber/resources/package-type"

    runHook postInstall
  '';

  # Chromium sandboxes with unprivileged user namespaces. The .deb falls back
  # to a setuid chrome-sandbox, which the Nix store cannot hold. Where user
  # namespaces are blocked, the wrapper stops with an explanation instead of
  # letting Chromium abort. PICHAMBER_DISABLE_SANDBOX=1 is the explicit opt-out.
  sandboxCheck = ''
    if [ -z "''${PICHAMBER_DISABLE_SANDBOX:-}" ] && ! ${util-linux}/bin/unshare --user true 2>/dev/null; then
      echo "pichamber: this system blocks unprivileged user namespaces, which Chromium's sandbox needs." >&2
      echo "pichamber: allow them (on NixOS: security.allowUserNamespaces = true), or set PICHAMBER_DISABLE_SANDBOX=1 to run without the sandbox." >&2
      exit 1
    fi
  '';

  # A shell wrapper, because the sandbox check and the flags below need shell expansion.
  postFixup = ''
    makeShellWrapper "$out/opt/PiChamber/pichamber-bin" "$out/bin/pichamber" \
      "''${gappsWrapperArgs[@]}" \
      --suffix PATH : ${lib.makeBinPath [ xdg-utils ]} \
      --run "$sandboxCheck" \
      --add-flags "\''${PICHAMBER_DISABLE_SANDBOX:+--no-sandbox}" \
      --add-flags "\''${NIXOS_OZONE_WL:+\''${WAYLAND_DISPLAY:+--ozone-platform-hint=auto --enable-features=WaylandWindowDecorations --enable-wayland-ime=true}}"
  '';

  meta = {
    description = "Desktop app for Pi Coding Agent sessions";
    homepage = "https://github.com/RyderAsKing/PiChamber";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
    ];
    mainProgram = "pichamber";
  };
}
