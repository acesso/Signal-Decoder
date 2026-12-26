# The control page's files (SRC, spiffs_data) copied into DST, gzipped: each file as NAME.gz
# (control_page.c sends it with Content-Encoding: gzip), except lcd_icons.txt (the firmware reads
# it) and files already compressed (fonts, images). Run at every build, before the SPIFFS image.
# cmake -DSRC=... -DDST=... -P gzip_pages.cmake
file(REMOVE_RECURSE "${DST}")
file(GLOB_RECURSE files RELATIVE "${SRC}" "${SRC}/*")
foreach(f IN LISTS files)
    get_filename_component(dir "${DST}/${f}" DIRECTORY)
    file(MAKE_DIRECTORY "${dir}")
    if(f MATCHES "(^|/)lcd_icons\\.txt$" OR f MATCHES "\\.(woff2|png|jpg|gz)$")
        file(COPY_FILE "${SRC}/${f}" "${DST}/${f}")
    else()
        file(ARCHIVE_CREATE OUTPUT "${DST}/${f}.gz" PATHS "${SRC}/${f}"
             FORMAT raw COMPRESSION GZip COMPRESSION_LEVEL 9 MTIME 0)
    endif()
endforeach()
