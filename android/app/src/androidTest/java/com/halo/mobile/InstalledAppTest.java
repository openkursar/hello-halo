package com.halo.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class InstalledAppTest {
    private final Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();

    @Test
    public void launcherOpensHalo() {
        assertEquals("com.halo.mobile", app.getPackageName());
        Intent launch = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
        assertNotNull(launch);
        assertEquals(new ComponentName(app, MainActivity.class), launch.getComponent());
    }

    @Test
    public void connectionServiceIsPrivateToHalo() throws PackageManager.NameNotFoundException {
        ComponentName service = new ComponentName(app, HaloForegroundService.class);
        ServiceInfo info = app.getPackageManager().getServiceInfo(service, 0);
        assertFalse(info.exported);
    }
}
