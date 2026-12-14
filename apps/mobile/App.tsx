import { StatusBar } from "expo-status-bar"
import { StyleSheet, Text, View } from "react-native"

// A placeholder screen. The phone app (approvals and reading) is its own
// epic; it does not use `packages/ui` or Effect yet.
export default function App() {
  return (
    <View style={styles.container}>
      <Text>Kunkodo</Text>
      <StatusBar style="auto" />
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#fff",
    alignItems: "center",
    justifyContent: "center"
  }
})
