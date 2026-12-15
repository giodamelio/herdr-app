{
  pkgs,
  lib,
  config,
  inputs,
  ...
}: {
  languages.rust.enable = true;

  packages = [
    pkgs.pkg-config
    pkgs.zig_0_16
    pkgs.clang
    pkgs.rustPlatform.bindgenHook
    pkgs.zstd
  ] ++ lib.optionals pkgs.stdenv.isLinux [
    pkgs.fontconfig
    pkgs.freetype
    pkgs.libxkbcommon
    pkgs.libxcb
    pkgs.wayland
    pkgs.vulkan-loader
  ] ++ lib.optionals pkgs.stdenv.isDarwin [
    pkgs.xcbuild
    pkgs.cctools
  ];

  env = {
    ZIG = lib.getExe pkgs.zig_0_16;
    ZSTD_SYS_USE_PKG_CONFIG = "1";
  } // lib.optionalAttrs pkgs.stdenv.isLinux {
    # GPUI loads these libraries at runtime rather than linking them directly.
    LD_LIBRARY_PATH = lib.makeLibraryPath [
      pkgs.vulkan-loader
      pkgs.wayland
      pkgs.libxkbcommon
    ];
  };
}
