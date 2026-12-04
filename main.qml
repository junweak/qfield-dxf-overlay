import QtQuick
import QtQuick.Controls
import org.qfield.core 1.0

// ---------------------------------------------------------------------------
// DXF Overlay - QField plugin entry point
//
// Adds a "DXF" button to the plugin toolbar. Tapping it opens the import
// dialog (qml/DxfImportDialog.qml), which reads a DXF from the project folder
// and drops it on the map as a temporary reference overlay.
// ---------------------------------------------------------------------------

Item {
    id: root

    property var overlayItem: null
    property int registerAttempts: 0

    Rectangle {
        id: button

        objectName: "dxfOverlayButton"
        width: 44
        height: 44
        radius: 22
        color: tap.pressed ? "#CC1B5E20" : "#E62E7D32"
        border.width: 1
        border.color: "#FFFFFF"

        Text {
            anchors.centerIn: parent
            text: "DXF"
            color: "#FFFFFF"
            font.pixelSize: 13
            font.bold: true
        }

        MouseArea {
            id: tap
            anchors.fill: parent
            onClicked: root.openOverlay()
        }
    }

    // The plugin toolbar may not exist yet when the plugin is loaded.
    Timer {
        id: registerTimer
        interval: 400
        repeat: true
        running: false
        onTriggered: {
            if (root.register()) {
                running = false;
            } else {
                root.registerAttempts += 1;
                if (root.registerAttempts > 25) {
                    running = false;
                    console.log("DXF overlay: could not reach the plugin toolbar");
                }
            }
        }
    }

    function register() {
        try {
            iface.addItemToPluginsToolbar(button);
            return true;
        } catch (e) {
            return false;
        }
    }

    function toast(message) {
        try {
            iface.mainWindow().displayToast(String(message));
        } catch (e) {
            console.log("DXF overlay: " + message);
        }
    }

    function openOverlay() {
        var mw = null;
        try {
            mw = iface.mainWindow();
        } catch (e) {
            mw = null;
        }
        if (!mw || !mw.contentItem) {
            toast("QField is still starting up");
            return;
        }

        var home = "";
        try {
            home = qgisProject.homePath || "";
        } catch (e2) {
            home = "";
        }
        if (!home) {
            toast("Open a project first");
            return;
        }

        if (!overlayItem) {
            var component = Qt.createComponent("qml/DxfImportDialog.qml");
            if (component.status !== Component.Ready) {
                toast("DXF overlay: " + component.errorString());
                return;
            }
            overlayItem = component.createObject(mw.contentItem, {
                "mainWindow": mw,
                "mapCanvas": iface.mapCanvas()
            });
        }
        if (overlayItem) {
            overlayItem.show();
        }
    }

    Component.onCompleted: {
        if (!register()) {
            registerTimer.running = true;
        }
    }
}
