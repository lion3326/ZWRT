include $(TOPDIR)/rules.mk

PKG_NAME:=pig
PKG_VERSION:=2.0.0
PKG_RELEASE:=114
PKG_LICENSE:=GPL-2.0

include $(INCLUDE_DIR)/package.mk

define Package/pig
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=3. Applications
  TITLE:=Prism-RS-WZFX (r114) Smart Policy Routing & NPU Bridge
  DEPENDS:=+ca-bundle +curl +libc
  DEFAULT:=n
endef

define Package/pig/description
  Prism-RS-WZFX 2.0.0-r114 (aarch64_cortex-a53) integrated LuCI policy routing
  controller with concord/mihomo core, geodata, NPU direct-TUN bridge and
  self-proxy detection. Packaged from Prism-RS-WZFX-2.0.0-r114.APK.
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Compile
endef

define Package/pig/install
	$(INSTALL_DIR) $(1)/etc
	$(INSTALL_DIR) $(1)/lib
	$(INSTALL_DIR) $(1)/usr
	$(INSTALL_DIR) $(1)/www
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_DIR) $(1)/etc/hotplug.d
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_DIR) $(1)/etc/prism-rs
	$(INSTALL_DIR) $(1)/etc/uci-defaults
	$(INSTALL_DIR) $(1)/lib/upgrade
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_DIR) $(1)/usr/libexec
	$(INSTALL_DIR) $(1)/usr/share
	$(INSTALL_DIR) $(1)/www/cgi-bin
	$(INSTALL_DIR) $(1)/www/luci-static
	$(INSTALL_DIR) $(1)/etc/hotplug.d/net
	$(INSTALL_DIR) $(1)/etc/prism-rs/core
	$(INSTALL_DIR) $(1)/etc/prism-rs/geodata
	$(INSTALL_DIR) $(1)/etc/prism-rs/ui
	$(INSTALL_DIR) $(1)/usr/libexec/prism-rs
	$(INSTALL_DIR) $(1)/usr/libexec/rpcd
	$(INSTALL_DIR) $(1)/usr/share/luci
	$(INSTALL_DIR) $(1)/usr/share/prism-rs
	$(INSTALL_DIR) $(1)/usr/share/rpcd
	$(INSTALL_DIR) $(1)/www/luci-static/resources
	$(INSTALL_DIR) $(1)/etc/prism-rs/ui/assets
	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d
	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DIR) $(1)/www/luci-static/resources/prism_rs
	$(INSTALL_DIR) $(1)/www/luci-static/resources/view
	$(INSTALL_DIR) $(1)/www/luci-static/resources/view/prism_rs
	$(INSTALL_DATA) ./files/etc/config/rs_selfproxy_detect $(1)/etc/config/rs_selfproxy_detect
	$(INSTALL_BIN) ./files/etc/hotplug.d/net/96-prism-rs $(1)/etc/hotplug.d/net/96-prism-rs
	$(INSTALL_BIN) ./files/etc/init.d/prism-rs $(1)/etc/init.d/prism-rs
	$(INSTALL_BIN) ./files/etc/init.d/prism-rs-banguard $(1)/etc/init.d/prism-rs-banguard
	$(INSTALL_BIN) ./files/etc/init.d/prism-rs-core $(1)/etc/init.d/prism-rs-core
	$(INSTALL_BIN) ./files/etc/init.d/prism-rs-core-health $(1)/etc/init.d/prism-rs-core-health
	$(INSTALL_BIN) ./files/etc/init.d/prism-rs-health $(1)/etc/init.d/prism-rs-health
	$(INSTALL_BIN) ./files/etc/init.d/prism-rs-speedtest $(1)/etc/init.d/prism-rs-speedtest
	$(INSTALL_BIN) ./files/etc/init.d/rs-selfproxy-detect $(1)/etc/init.d/rs-selfproxy-detect
	$(INSTALL_DATA) ./files/etc/prism-rs/cn_ipv4.txt $(1)/etc/prism-rs/cn_ipv4.txt
	$(INSTALL_DATA) ./files/etc/prism-rs/cn_ipv6.txt $(1)/etc/prism-rs/cn_ipv6.txt
	$(INSTALL_BIN) ./files/etc/prism-rs/core/concord $(1)/etc/prism-rs/core/concord
	$(INSTALL_DATA) ./files/etc/prism-rs/core/concord.version $(1)/etc/prism-rs/core/concord.version
	$(INSTALL_BIN) ./files/etc/prism-rs/core/mihomo $(1)/etc/prism-rs/core/mihomo
	$(INSTALL_DATA) ./files/etc/prism-rs/geodata/GeoSite.dat $(1)/etc/prism-rs/geodata/GeoSite.dat
	$(INSTALL_DATA) ./files/etc/prism-rs/geodata/geoip.metadb $(1)/etc/prism-rs/geodata/geoip.metadb
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/THIRD_PARTY_NOTICES.md $(1)/etc/prism-rs/ui/THIRD_PARTY_NOTICES.md
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/apple-touch-icon.png $(1)/etc/prism-rs/ui/apple-touch-icon.png
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/favicon-dark.svg $(1)/etc/prism-rs/ui/favicon-dark.svg
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/favicon.ico $(1)/etc/prism-rs/ui/favicon.ico
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/favicon.svg $(1)/etc/prism-rs/ui/favicon.svg
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/icon.svg $(1)/etc/prism-rs/ui/icon.svg
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/index.html $(1)/etc/prism-rs/ui/index.html
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/manifest.webmanifest $(1)/etc/prism-rs/ui/manifest.webmanifest
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/pwa-192x192.png $(1)/etc/prism-rs/ui/pwa-192x192.png
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/pwa-512x512.png $(1)/etc/prism-rs/ui/pwa-512x512.png
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/pwa-maskable-192x192.png $(1)/etc/prism-rs/ui/pwa-maskable-192x192.png
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/pwa-maskable-512x512.png $(1)/etc/prism-rs/ui/pwa-maskable-512x512.png
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/registerSW.js $(1)/etc/prism-rs/ui/registerSW.js
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/sw.js $(1)/etc/prism-rs/ui/sw.js
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/workbox-9c191d2f.js $(1)/etc/prism-rs/ui/workbox-9c191d2f.js
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/EarthGlobeCard-B1l-Y9of.js $(1)/etc/prism-rs/ui/assets/EarthGlobeCard-B1l-Y9of.js
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/EarthGlobeCard-DQPfbIzt.css $(1)/etc/prism-rs/ui/assets/EarthGlobeCard-DQPfbIzt.css
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/NotoColorEmoji-flagsonly-CWWDk9km.ttf $(1)/etc/prism-rs/ui/assets/NotoColorEmoji-flagsonly-CWWDk9km.ttf
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/TwemojiMozilla-flags-B12sb_Bp.woff2 $(1)/etc/prism-rs/ui/assets/TwemojiMozilla-flags-B12sb_Bp.woff2
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/background-DTLDDGUj.jpg $(1)/etc/prism-rs/ui/assets/background-DTLDDGUj.jpg
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/connection-geoip-database-uQAjLuNq.js $(1)/etc/prism-rs/ui/assets/connection-geoip-database-uQAjLuNq.js
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/dae-BJ1zpMDJ.jpg $(1)/etc/prism-rs/ui/assets/dae-BJ1zpMDJ.jpg
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/earth-day-O5DYyPrv.webp $(1)/etc/prism-rs/ui/assets/earth-day-O5DYyPrv.webp
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/earth-night-DiMNTAKM.webp $(1)/etc/prism-rs/ui/assets/earth-night-DiMNTAKM.webp
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/earth-renderer-Dh_x8rMR.js $(1)/etc/prism-rs/ui/assets/earth-renderer-Dh_x8rMR.js
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/earth-surface-DQPefyI6.webp $(1)/etc/prism-rs/ui/assets/earth-surface-DQPefyI6.webp
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/geoip.worker-CYCCgy29.js $(1)/etc/prism-rs/ui/assets/geoip.worker-CYCCgy29.js
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/index-CKTMyiYj.css $(1)/etc/prism-rs/ui/assets/index-CKTMyiYj.css
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/index-pEas8lRg.js $(1)/etc/prism-rs/ui/assets/index-pEas8lRg.js
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/metacubex-BlQkOUXT.jpg $(1)/etc/prism-rs/ui/assets/metacubex-BlQkOUXT.jpg
	$(INSTALL_DATA) ./files/etc/prism-rs/ui/assets/palette-DPyxzM37.js $(1)/etc/prism-rs/ui/assets/palette-DPyxzM37.js
	$(INSTALL_BIN) ./files/etc/uci-defaults/99-prism-rs-defaults $(1)/etc/uci-defaults/99-prism-rs-defaults
	$(INSTALL_BIN) ./files/lib/upgrade/prism-rs.sh $(1)/lib/upgrade/prism-rs.sh
	$(INSTALL_BIN) ./files/usr/bin/rs-selfproxy-detect.sh $(1)/usr/bin/rs-selfproxy-detect.sh
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/banguard-watch.uc $(1)/usr/libexec/prism-rs/banguard-watch.uc
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/banguard.uc $(1)/usr/libexec/prism-rs/banguard.uc
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/core-health.sh $(1)/usr/libexec/prism-rs/core-health.sh
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/core-sched-speedtest $(1)/usr/libexec/prism-rs/core-sched-speedtest
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/fw4-include.sh $(1)/usr/libexec/prism-rs/fw4-include.sh
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/node-health.uc $(1)/usr/libexec/prism-rs/node-health.uc
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-banguard $(1)/usr/libexec/prism-rs/prism-rs-banguard
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-ctl $(1)/usr/libexec/prism-rs/prism-rs-ctl
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-dnsmode $(1)/usr/libexec/prism-rs/prism-rs-dnsmode
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-follow-lite $(1)/usr/libexec/prism-rs/prism-rs-follow-lite
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-group $(1)/usr/libexec/prism-rs/prism-rs-group
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-import-tsv $(1)/usr/libexec/prism-rs/prism-rs-import-tsv
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-mem $(1)/usr/libexec/prism-rs/prism-rs-mem
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-speedtest $(1)/usr/libexec/prism-rs/prism-rs-speedtest
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-speedtest-defaults $(1)/usr/libexec/prism-rs/prism-rs-speedtest-defaults
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/prism-rs-trim-libs $(1)/usr/libexec/prism-rs/prism-rs-trim-libs
	$(INSTALL_BIN) ./files/usr/libexec/prism-rs/start-gateway.sh $(1)/usr/libexec/prism-rs/start-gateway.sh
	$(INSTALL_BIN) ./files/usr/libexec/rpcd/luci.prism_rs $(1)/usr/libexec/rpcd/luci.prism_rs
	$(INSTALL_BIN) ./files/usr/libexec/rpcd/luci.rs_selfproxy $(1)/usr/libexec/rpcd/luci.rs_selfproxy
	$(INSTALL_DATA) ./files/usr/share/luci/menu.d/luci-app-prism-rs.json $(1)/usr/share/luci/menu.d/luci-app-prism-rs.json
	$(INSTALL_DATA) ./files/usr/share/prism-rs/version $(1)/usr/share/prism-rs/version
	$(INSTALL_DATA) ./files/usr/share/rpcd/acl.d/luci-app-prism-rs.json $(1)/usr/share/rpcd/acl.d/luci-app-prism-rs.json
	$(INSTALL_BIN) ./files/www/cgi-bin/prism-rs-upload $(1)/www/cgi-bin/prism-rs-upload
	$(INSTALL_BIN) ./files/www/cgi-bin/rs-selfproxy-clientip $(1)/www/cgi-bin/rs-selfproxy-clientip
	$(INSTALL_DATA) ./files/www/luci-static/resources/prism_rs/api.js $(1)/www/luci-static/resources/prism_rs/api.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/acl.js $(1)/www/luci-static/resources/view/prism_rs/acl.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/ban.js $(1)/www/luci-static/resources/view/prism_rs/ban.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/diag.js $(1)/www/luci-static/resources/view/prism_rs/diag.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/optimize.js $(1)/www/luci-static/resources/view/prism_rs/optimize.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/profile.js $(1)/www/luci-static/resources/view/prism_rs/profile.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/routing.js $(1)/www/luci-static/resources/view/prism_rs/routing.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/sec.js $(1)/www/luci-static/resources/view/prism_rs/sec.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/selfproxy.js $(1)/www/luci-static/resources/view/prism_rs/selfproxy.js
	$(INSTALL_DATA) ./files/www/luci-static/resources/view/prism_rs/service.js $(1)/www/luci-static/resources/view/prism_rs/service.js
endef

define Package/pig/postinst
#!/bin/sh
[ "$${IPKG_NO_SCRIPT}" = "1" ] && exit 0
[ -s $${IPKG_INSTROOT}/lib/functions.sh ] || exit 0
. $${IPKG_INSTROOT}/lib/functions.sh
export root="$${IPKG_INSTROOT}"
export pkgname="pig"
add_group_and_user
default_postinst
[ -n "$${IPKG_INSTROOT}" ] || { rm -f /tmp/luci-indexcache.*
	rm -rf /tmp/luci-modulecache/
	/etc/init.d/rpcd reload 2>/dev/null
	exit 0
}
endef

define Package/pig/prerm
#!/bin/sh
[ -s $${IPKG_INSTROOT}/lib/functions.sh ] || exit 0
. $${IPKG_INSTROOT}/lib/functions.sh
export root="$${IPKG_INSTROOT}"
export pkgname="pig"
default_prerm
endef

$(eval $(call BuildPackage,pig))
