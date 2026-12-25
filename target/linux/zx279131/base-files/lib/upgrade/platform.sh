# SPDX-License-Identifier: GPL-2.0-only
#
# ZX279131 sysupgrade platform hooks for Ruijie T60G.
#
# The stock T60G U-Boot bootcmd reads the 480-byte ZTE vendor-header wrapped
# image from kernel0 (NAND offset 0x200000) and runs `bootm 0x880001e0`.
# kernel0 is therefore the active boot slot.  The rootfs is embedded in the
# FIT initrd, so the Linux kernel0 partition (28 MiB) holds the complete
# header + FIT payload.  The last 4 MiB of the same physical kernel0 area is
# exposed as the separate `persist` MTD partition for /etc overlay storage
# and is deliberately preserved by sysupgrade.
# u-boot, kernel1 and all other stock partitions are never touched.

PART_NAME=firmware
REQUIRE_IMAGE_METADATA=1
RAMFS_COPY_BIN='flash_erase nandwrite'

t60g_le32() {
	set -- $(dd if="$1" bs=4 skip="$2" count=1 2>/dev/null | hexdump -v -n 4 -e '1/1 "0x%02x "')
	[ $# -eq 4 ] || return 1
	echo $(( $1 + ($2 << 8) + ($3 << 16) + ($4 << 24) ))
}

t60g_be32() {
	set -- $(dd if="$1" bs=4 skip="$2" count=1 2>/dev/null | hexdump -v -n 4 -e '1/1 "0x%02x "')
	[ $# -eq 4 ] || return 1
	echo $(( ($1 << 24) + ($2 << 16) + ($3 << 8) + $4 ))
}

t60g_mtd_writeable() {
	local idx="$1" flags
	[ -n "$idx" ] || return 1
	flags="$(cat "/sys/class/mtd/mtd${idx}/flags" 2>/dev/null)" || return 1
	[ $((flags & 0x400)) -ne 0 ]
}

t60g_check_image() {
	local img="$1" img_size magic fit_total_sz fit_sz fit_ofs rootfs_ofs
	local total_sz rootfs_sz fit_magic fit_tot mtd_idx part_sz

	[ -f "$img" ] || {
		echo "image file not found: $img" >&2
		return 1
	}

	img_size="$(wc -c < "$img" 2>/dev/null)" || return 1
	img_size=$((img_size))
	[ "$img_size" -ge 512 ] || {
		echo "ZTE ONU image too small" >&2
		return 1
	}

	magic="$(dd if="$img" bs=16 count=1 2>/dev/null | hexdump -v -n 16 -e '1/1 "%02x"')"
	[ "$magic" = "999999994444444455555555aaaaaaaa" ] || {
		echo "invalid ZTE ONU firmware magic" >&2
		return 1
	}

	fit_total_sz="$(t60g_le32 "$img" 21)" || return 1
	fit_sz="$(t60g_le32 "$img" 22)" || return 1
	fit_ofs="$(t60g_le32 "$img" 23)" || return 1
	rootfs_ofs="$(t60g_le32 "$img" 25)" || return 1
	total_sz="$(t60g_le32 "$img" 26)" || return 1
	rootfs_sz="$(t60g_le32 "$img" 27)" || return 1

	[ "$fit_ofs" -eq 480 ] || {
		echo "invalid ZTE ONU FIT header offset ($fit_ofs)" >&2
		return 1
	}
	[ "$fit_total_sz" -eq $((fit_ofs + ((fit_sz + 15) & ~15))) ] || {
		echo "invalid ZTE ONU header sizes" >&2
		return 1
	}
	[ "$total_sz" -eq "$fit_total_sz" ] || {
		echo "unexpected rootfs payload in T60G sysupgrade image" >&2
		return 1
	}
	[ "$rootfs_sz" -eq 0 ] && [ "$rootfs_ofs" -eq 0 ] || {
		echo "T60G sysupgrade image must be FIT-only (rootfs offset=$rootfs_ofs size=$rootfs_sz)" >&2
		return 1
	}
	[ "$img_size" -ge "$total_sz" ] || {
		echo "ZTE ONU image truncated (file=$img_size header=$total_sz)" >&2
		return 1
	}

	fit_magic="$(dd if="$img" bs=1 skip=480 count=4 2>/dev/null | hexdump -v -n 4 -e '1/1 "%02x"')"
	[ "$fit_magic" = "d00dfeed" ] || {
		echo "invalid FIT payload magic ($fit_magic)" >&2
		return 1
	}
	fit_tot="$(t60g_be32 "$img" 121)" || return 1
	[ "$fit_tot" -eq "$fit_sz" ] || {
		echo "FIT totalsize mismatch (header=$fit_sz FIT=$fit_tot)" >&2
		return 1
	}

	mtd_idx="$(find_mtd_index kernel0)"
	[ -n "$mtd_idx" ] || {
		echo "kernel0 MTD partition not found" >&2
		return 1
	}
	t60g_mtd_writeable "$mtd_idx" || {
		echo "flash upgrade disabled: kernel0 (mtd${mtd_idx}) is read-only" >&2
		return 1
	}
	if [ -r "/sys/class/mtd/mtd${mtd_idx}/size" ]; then
		part_sz="$(cat "/sys/class/mtd/mtd${mtd_idx}/size" 2>/dev/null)"
		if [ -n "$part_sz" ] && [ "$total_sz" -gt "$((part_sz))" ]; then
			echo "ZTE ONU image ($total_sz bytes) exceeds kernel0 partition ($part_sz bytes)" >&2
			return 1
		fi
	fi

	return 0
}

platform_check_image() {
	local board="$(board_name)"

	case "$board" in
	ruijie,t60g)
		t60g_check_image "$1"
		;;
	*)
		echo "Unsupported ZX279131 board for sysupgrade: $board" >&2
		return 1
		;;
	esac
}

platform_do_upgrade() {
	local board="$(board_name)"

	case "$board" in
	ruijie,t60g)
		local img="$1" mtd_idx mtddev total_sz
		mtd_idx="$(find_mtd_index kernel0)"
		[ -n "$mtd_idx" ] || {
			echo "kernel0 MTD partition not found" >&2
			return 1
		}
		mtddev="/dev/mtd${mtd_idx}"
		[ -c "$mtddev" ] || {
			echo "MTD character device $mtddev not found" >&2
			return 1
		}
		t60g_mtd_writeable "$mtd_idx" || {
			echo "flash upgrade disabled: kernel0 (mtd${mtd_idx}) is read-only" >&2
			return 1
		}
		total_sz="$(t60g_le32 "$img" 26)" || return 1
		echo "Erasing kernel0 ($mtddev) only..." >&2
		flash_erase "$mtddev" 0 0 || {
			echo "failed to erase $mtddev (kernel0)" >&2
			return 1
		}
		echo "Writing ZTE header + FIT payload ($total_sz bytes) to kernel0..." >&2
		nandwrite -p --input-size="$total_sz" "$mtddev" "$img" || {
			echo "failed to write image to $mtddev (kernel0)" >&2
			return 1
		}
		if [ -z "$UPGRADE_BACKUP" ]; then
			local p_idx p_dev p_mp
			p_idx="$(find_mtd_index persist)"
			if [ -n "$p_idx" ] && [ -c "/dev/mtd${p_idx}" ] && t60g_mtd_writeable "$p_idx"; then
				p_dev="/dev/mtd${p_idx}"
				for p_mp in $(awk -v idx="$p_idx" '$1 == "/dev/mtdblock" idx || $1 == "mtd" idx || $1 == "mtd:persist" { print $2 }' /proc/mounts 2>/dev/null); do
					umount -l "$p_mp" 2>/dev/null || true
				done
				echo "Clearing persist partition ($p_dev) for sysupgrade -n..." >&2
				flash_erase "$p_dev" 0 0 || {
					echo "warning: failed to erase $p_dev (persist)" >&2
				}
			fi
		fi
		sync
		;;
	*)
		echo "Unsupported ZX279131 board for sysupgrade: $board" >&2
		return 1
		;;
	esac
}
