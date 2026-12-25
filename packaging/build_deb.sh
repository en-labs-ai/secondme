#!/bin/bash
# Linux package: dist/SecondMe (built with: pyinstaller packaging/secondme.spec) -> dist/secondme.deb
#   bash packaging/build_deb.sh 1.2.3
set -euo pipefail
cd "$(dirname "$0")/.."

root=build/deb
rm -rf "$root"
mkdir -p "$root"/{DEBIAN,opt,usr/bin,usr/share/applications,usr/share/icons/hicolor/512x512/apps}
cp -a dist/SecondMe "$root/opt/secondme"
cp src/secondme/web/static/brand/icon-512.png "$root/usr/share/icons/hicolor/512x512/apps/secondme.png"

# Commands for the terminal: secondme and secondme-client
printf '#!/bin/sh\nexec /opt/secondme/SecondMe "$@"\n' > "$root/usr/bin/secondme"
printf '#!/bin/sh\nexec /opt/secondme/SecondMe -m secondme.client "$@"\n' > "$root/usr/bin/secondme-client"
chmod 755 "$root"/usr/bin/*

cat > "$root/usr/share/applications/secondme.desktop" <<END
[Desktop Entry]
Type=Application
Name=SecondMe
Comment=Your personal AI second brain
Exec=/opt/secondme/SecondMe
Icon=secondme
Categories=Office;
StartupWMClass=SecondMe
END

# The system provides GTK + WebKit (the window), the tray icon's library and git.
cat > "$root/DEBIAN/control" <<END
Package: secondme
Version: $1
Architecture: amd64
Maintainer: en-labs-ai
Installed-Size: $(du -sk "$root/opt" | cut -f1)
Depends: libc6 (>= 2.35), libstdc++6, libgirepository-1.0-1, gir1.2-gtk-3.0, gir1.2-webkit2-4.1, xdg-utils
Recommends: gir1.2-ayatanaappindicator3-0.1, git
Description: Your personal AI second brain
 Knowledge, memory, skills and agents. Runs on your computer; no Python needed.
END

# Stop a running SecondMe before its files are replaced or removed.
cat > "$root/DEBIAN/prerm" <<'END'
#!/bin/sh
pkill -f '^/opt/secondme/' || true
END
chmod 755 "$root/DEBIAN/prerm"

dpkg-deb --root-owner-group -Zxz --build "$root" dist/secondme.deb
