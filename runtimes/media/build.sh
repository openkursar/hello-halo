#!/bin/sh
# Run in a clean directory containing the corresponding source archives.
set -eu

target=$1
jobs=${2:-4}
tar -xf ffmpeg-8.1.4.tar.xz
cd ffmpeg-8.1.4
case "$target" in
  darwin-arm64|darwin-x64)
    arch=arm64
    if [ "$target" = darwin-x64 ]; then arch=x86_64; fi
    flags="-arch $arch -mmacosx-version-min=12.0"
    set -- --target-os=darwin --enable-cross-compile --arch="$arch" --cc=clang \
      --extra-cflags="$flags" --extra-ldflags="$flags"
    ;;
  win32-x64|linux-x64|linux-arm64)
    case "$target" in
      win32-x64) triple=x86_64-windows-gnu; os=mingw32 ;;
      linux-x64) triple=x86_64-linux-musl; os=linux ;;
      linux-arm64) triple=aarch64-linux-musl; os=linux ;;
    esac
    cc="zig cc -target $triple"
    # zlib's portable core needs no configure-time host probes.
    tar -xf ../zlib-1.4.tar.gz
    (
      cd zlib-1.4
      for unit in adler32 crc32 deflate infback inffast inflate inftrees trees zutil compress uncompr; do
        $cc -O2 -c "$unit.c" -o "$unit.o"
      done
      zig ar rcs libz.a ./*.o
    )
    set -- --target-os="$os" --enable-cross-compile --arch="${triple%%-*}" --cc="$cc" \
      --ar='zig ar' --ranlib='zig ranlib' --disable-stripping --pkg-config=false \
      --extra-cflags=-Izlib-1.4 --extra-ldflags='-Lzlib-1.4 -static -s'
    ;;
  *) echo "Unsupported media runtime target: $target" >&2; exit 1 ;;
esac

# --disable-debug also forces a GNU ld workaround that LLD rejects on Windows.
debug=--disable-debug
if [ "$target" = win32-x64 ]; then debug=--enable-debug=0; fi
./configure "$@" "$debug" --disable-autodetect --disable-network --disable-x86asm --disable-doc \
  --disable-ffprobe --disable-ffplay --disable-avdevice --disable-hwaccels --enable-zlib \
  --disable-protocols --enable-protocol=fd,pipe \
  --disable-demuxers --enable-demuxer=mov,matroska,mpegts,mpegps,mxf,avi,asf,flv,ogg,wav,aiff,flac,mp3,aac,ac3,eac3,caf,w64,amr,ape,wv \
  --disable-muxers --enable-muxer=null,image2pipe,pcm_s16le,rawvideo \
  --disable-encoders --enable-encoder=mjpeg,png,pcm_s16le,rawvideo \
  --disable-filters --enable-filter=scale,crop,select,trim,atrim,aresample,asetpts,transpose,hflip,vflip,rotate,format,aformat,setsar,null,anull

grep -qx 'CONFIG_ZLIB=yes' ffbuild/config.mak
grep -qx 'CONFIG_FD_PROTOCOL=yes' ffbuild/config.mak
grep -qx 'CONFIG_PNG_ENCODER=yes' ffbuild/config.mak
grep -qx 'CONFIG_RAWVIDEO_ENCODER=yes' ffbuild/config.mak
grep -qx 'CONFIG_RAWVIDEO_MUXER=yes' ffbuild/config.mak
grep -qx '#define FFMPEG_LICENSE "LGPL version 2.1 or later"' config.h
make -s -j"$jobs" all
