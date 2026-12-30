use jni::{
    objects::{JClass, JDoubleArray, JObject, JValue},
    JavaVM,
};

fn call(
    id: u64,
    source: &str,
    args: [f64; 9],
    title: &str,
    artist: &str,
    artwork: &[u8],
    next_audio: &str,
) -> Option<[f64; 7]> {
    let context = ndk_context::android_context();
    // SAFETY: Android owns the VM and the global application context.
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }.ok()?;
    let context = unsafe { JObject::from_raw(context.context().cast()) };
    let mut env = vm.attach_current_thread().ok()?;
    let loader = env
        .call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .ok()?
        .l()
        .ok()?;
    let name = env.new_string("pw.pawchive.client.NativePlayback").ok()?;
    let class = JClass::from(
        env.call_method(
            loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&name)],
        )
        .ok()?
        .l()
        .ok()?,
    );
    let url = env.new_string(source).ok()?;
    let title = env.new_string(title).ok()?;
    let artist = env.new_string(artist).ok()?;
    let artwork = env.byte_array_from_slice(artwork).ok()?;
    let next_audio = env.new_string(next_audio).ok()?;
    let params = env.new_double_array(9).ok()?;
    env.set_double_array_region(&params, 0, &args).ok()?;
    let output = env
        .call_static_method(
            class,
            "update",
            "(JLjava/lang/String;[DLjava/lang/String;Ljava/lang/String;[BLjava/lang/String;)[D",
            &[
                JValue::Long(id as i64),
                JValue::Object(&url),
                JValue::Object(&params),
                JValue::Object(&title),
                JValue::Object(&artist),
                JValue::Object(&artwork),
                JValue::Object(&next_audio),
            ],
        )
        .ok()?
        .l()
        .ok()?;
    let mut result = [0.; 7];
    env.get_double_array_region(JDoubleArray::from(output), 0, &mut result)
        .ok()?;
    Some(result)
}

pub(super) async fn update(
    id: u64,
    source: Option<String>,
    args: [f64; 9],
    title: Option<String>,
    artist: Option<String>,
    artwork: Vec<u8>,
    next_audio: Option<String>,
) -> Option<[f64; 7]> {
    tokio::task::spawn_blocking(move || {
        call(
            id,
            source.as_deref().unwrap_or(""),
            args,
            title.as_deref().unwrap_or(""),
            artist.as_deref().unwrap_or(""),
            &artwork,
            next_audio.as_deref().unwrap_or(""),
        )
    })
    .await
    .ok()
    .flatten()
}
pub(super) fn stop(id: u64) {
    tauri::async_runtime::spawn_blocking(move || call(id, "stop", [0.; 9], "", "", &[], ""));
}
