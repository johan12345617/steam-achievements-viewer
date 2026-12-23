package expo.modules.videocapabilities

import android.annotation.TargetApi
import android.media.MediaCodecInfo.CodecProfileLevel
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.view.Display
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class VideoCapabilitiesModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("VideoCapabilities")

    AsyncFunction("supportsAv1") { width: Int, height: Int, fps: Double, bitrate: Int,
                                   levelIndex: Int, bitDepth: Int, hdr10: Boolean ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || levelIndex !in 0..23) {
        return@AsyncFunction false
      }
      if (hdr10 && !supportsHdr10()) return@AsyncFunction false

      val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AV1, width, height).apply {
        setFloat(MediaFormat.KEY_FRAME_RATE, fps.toFloat())
        setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
        // Android represents AV1 seq_level_idx as a one-hot bit mask.
        setInteger(MediaFormat.KEY_LEVEL, 1 shl levelIndex)
        setInteger(MediaFormat.KEY_PROFILE, when {
          hdr10 -> CodecProfileLevel.AV1ProfileMain10HDR10
          bitDepth == 10 -> CodecProfileLevel.AV1ProfileMain10
          else -> CodecProfileLevel.AV1ProfileMain8
        })
        if (hdr10) {
          setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT2020)
          setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_ST2084)
        }
      }

      MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.any { info ->
        if (info.isEncoder || info.isAlias || !info.isHardwareAccelerated || info.isSoftwareOnly ||
          MediaFormat.MIMETYPE_VIDEO_AV1 !in info.supportedTypes) return@any false

        val capabilities = info.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AV1)
        // Nominal size/rate support alone does not guarantee real-time decoding.
        capabilities.isFormatSupported(format) &&
          capabilities.videoCapabilities?.supportedPerformancePoints?.any { it.covers(format) } == true
      }
    }
  }

  @TargetApi(Build.VERSION_CODES.Q)
  @Suppress("DEPRECATION")
  private fun supportsHdr10(): Boolean {
    val activity = appContext.currentActivity ?: return false
    val display = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) activity.display
                  else activity.windowManager.defaultDisplay
    return display?.hdrCapabilities?.supportedHdrTypes?.contains(Display.HdrCapabilities.HDR_TYPE_HDR10) == true
  }
}
